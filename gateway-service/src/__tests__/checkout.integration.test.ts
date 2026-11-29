import { createHmac, randomUUID } from "node:crypto";
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { encodePaymentSignatureHeader, decodePaymentRequiredHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCheckout } from "../checkout/app.js";
import { checkoutConfig } from "../checkout/model.js";
import { CheckoutStore } from "../checkout/store.js";
import { StripeCheckout } from "../checkout/stripe.js";

const dbUrl = process.env.CHECKOUT_TEST_DATABASE_URL;
const baseUrl = "https://checkout.example.test";
const seller = Keypair.random().publicKey();
const payer = Keypair.random().publicKey();
const sessionId = "cs_test_example123";
const stripeAccount = "acct_merchant123";
const checkoutEnv = {
  CHECKOUT_BASE_URL: baseUrl,
  CHECKOUT_PILOT_TOKEN: "pilot".repeat(8),
  CHECKOUT_MERCHANT_TOKEN: "merchant".repeat(8),
  CHECKOUT_TOKEN_SECRET: "server-only".repeat(8),
  CHECKOUT_MERCHANT_ID: "testmerchant",
  CHECKOUT_SELLER_ADDRESS: seller,
  CHECKOUT_STRIPE_ACCOUNT: stripeAccount,
  CHECKOUT_STRIPE_SECRET_KEY: "sk_test_fixture",
  CHECKOUT_STRIPE_WEBHOOK_SECRET: "whsec_fixture",
};
const config = checkoutConfig(checkoutEnv);
const scope = "/v1/checkout";
const json = { "Content-Type": "application/json" };
const access = (token: string) => ({ Authorization: "Bearer " + token });
const paidHash = "d".repeat(64);
const tx = new Map<string, rpc.Api.GetTransactionResponse>();

const sessionFixture = {
  id: sessionId, livemode: false, mode: "payment", status: "open",
  url: "https://checkout.stripe.com/c/pay/cs_test_example123",
  amount_total: 500, currency: "usd", client_reference_id: "", expires_at: 0,
  payment_method_types: ["card"],
  metadata: { veridex_attempt: "" }, payment_status: "unpaid",
  payment_intent: undefined as unknown,
};
const stripeFetch = vi.fn<typeof fetch>(async (input, init) => {
  const url = new URL(String(input));
  expect(url.origin).toBe("https://api.stripe.com");
  expect(new Headers(init?.headers).get("Stripe-Account")).toBe(stripeAccount);
  if (init?.method === "POST") {
    const form = new URLSearchParams(String(init.body));
    expect(form.get("allowed_payment_method_types[0]")).toBe("card");
    expect(form.has("payment_method_types[0]")).toBe(false);
    sessionFixture.expires_at = Number(form.get("expires_at"));
    sessionFixture.metadata.veridex_attempt = form.get("metadata[veridex_attempt]")!;
    sessionFixture.client_reference_id = form.get("client_reference_id")!;
    expect(new Headers(init.headers).get("Idempotency-Key"))
      .toBe("veridex-checkout-" + sessionFixture.metadata.veridex_attempt);
  }
  if (url.pathname === "/v1/refunds") {
    expect(url.searchParams.get("charge")).toBe("ch_fixture");
    const created = Math.floor(Date.now() / 1000);
    return Response.json({ has_more: false, data: [
      { id: "re_partial", charge: "ch_fixture", status: "succeeded", amount: 100, currency: "usd", created },
      { id: "re_pending", charge: "ch_fixture", status: "pending", amount: 30, currency: "usd", created },
    ] });
  }
  return Response.json(sessionFixture);
});
const settle = vi.fn(async () => ({ network: "stellar:testnet" as const, transaction: paidHash, success: false, payer }));
const resourceServer = new x402ResourceServer({
  getSupported: async () => ({
    kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }],
    extensions: [],
    signers: {},
  }),
  verify: async () => ({ isValid: true, payer }),
  settle,
}).register("stellar:testnet", new ExactStellarScheme());

it("accepts a signed-in CLI profile only for a direct loopback sandbox", () => {
  const env = {
    ...checkoutEnv,
    CHECKOUT_BASE_URL: "http://127.0.0.1:3005",
    CHECKOUT_STRIPE_MODE: "direct",
    CHECKOUT_STRIPE_TRANSPORT: "cli",
    CHECKOUT_STRIPE_SECRET_KEY: "",
  };
  expect(checkoutConfig(env).stripe).toMatchObject({ account: stripeAccount, transport: "cli" });
  expect(checkoutConfig(env).stripe?.key).toBeUndefined();
  expect(() => checkoutConfig({ ...env, CHECKOUT_BASE_URL: baseUrl })).toThrow(/loopback/);
  expect(() => checkoutConfig({ ...env, CHECKOUT_STRIPE_MODE: "connect" })).toThrow(/direct/);
});

it("verifies a direct sandbox account before creating checkout without a Connect header", async () => {
  const calls: string[] = [];
  const stripe = new StripeCheckout("sk_test_fixture", async (url, init) => {
    expect(new Headers(init?.headers).has("Stripe-Account")).toBe(false);
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === "/v1/account") return Response.json({ id: stripeAccount });
    const form = new URLSearchParams(String(init?.body));
    return Response.json({
      ...sessionFixture,
      client_reference_id: form.get("client_reference_id"),
      metadata: { veridex_attempt: form.get("metadata[veridex_attempt]") },
      expires_at: Number(form.get("expires_at")),
    });
  });
  const order = {
    id: randomUUID(), acceptedAttemptId: null, attributionId: null,
    quote: {
      ...config.offer, quoteId: randomUUID(), baseUrl, issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 90 * 60_000).toISOString(),
      options: { ...config.offer.options, stripe: { ...config.offer.options.stripe!, accountMode: "direct" as const } },
    },
  };
  const attempt = {
    id: randomUUID(), orderId: order.id, rail: "stripe" as const, state: "pending" as const,
    reference: null, authorizationId: null, payer: null, checkoutUrl: null, startedAt: new Date(), scanLedger: null, scanCursor: null, recoveryReason: null,
  };
  expect(await stripe.start(order, attempt)).toMatchObject({ reference: sessionId });
  expect(calls).toEqual(["/v1/account", "/v1/checkout/sessions"]);
  order.quote.options.stripe.account = "acct_foreign";
  await expect(stripe.start(order, attempt)).rejects.toMatchObject({ code: "stripe_account_mismatch" });
  expect(calls).toHaveLength(2);
});

describe.skipIf(!dbUrl)("checkout with PostgreSQL", () => {
  const schema = "checkout_test_" + randomUUID().replace(/-/g, "");
  const admin = new Pool({ connectionString: dbUrl });
  const pool = new Pool({ connectionString: dbUrl, options: "-c search_path=" + schema });
  const store = new CheckoutStore(pool);
  const retention = { oldestLedger: 10, latestLedger: 50, oldestLedgerCloseTime: "0", latestLedgerCloseTime: "0" };
  const getEvents = vi.fn<rpc.Server["getEvents"]>().mockResolvedValue({
    ...retention, cursor: "", events: [],
  });
  const runtime = () => createCheckout(config, new CheckoutStore(pool), resourceServer, {
    stripeFetch,
    ledger: {
      getLatestLedger: async () => ({ sequence: 42 }) as Awaited<ReturnType<rpc.Server["getLatestLedger"]>>,
      getHealth: async () => ({ ...retention, status: "healthy", ledgerRetentionWindow: 100 }),
      getEvents,
      getTransaction: async (hash) => tx.get(hash) ?? {
      status: rpc.Api.GetTransactionStatus.NOT_FOUND, txHash: hash, latestLedger: 2,
      latestLedgerCloseTime: 0, oldestLedger: 1, oldestLedgerCloseTime: 0,
    } },
  });
  let live: ReturnType<typeof runtime>;
  beforeAll(async () => {
    await admin.query("CREATE SCHEMA " + schema);
    await store.initialize();
    await resourceServer.initialize();
    live = runtime();
  });
  afterAll(async () => {
    await pool.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  });

  it("delivers the same Stripe order once after signed duplicate and out-of-order events", async () => {
    const request = (key: string, body: unknown) => live.app.request("/orders", {
      method: "POST",
      headers: { ...access(config.pilotToken), ...json, "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    const offer = (await (await live.app.request("/offers?rail=stripe&q=pass")).json()).offers[0];
    expect(offer.options.stellar.currency).toBe("USDC");
    expect(offer.offerVersion).toBe("v1");
    const args = { rail: "stripe", offerId: offer.offerId, offerVersion: offer.offerVersion, referral: offer.referral };
    const key = randomUUID();
    const [first, replay] = await Promise.all([request(key, args), request(key, args)]);
    const order = await first.json();
    expect(order.attributionId).toBeTruthy();
    expect(await replay.json()).toEqual(order);
    expect((await request(key, { ...args, rail: "stellar" })).status).toBe(409);
    const headers = access(order.buyerToken);
    expect((await live.app.request("/orders/" + order.orderId)).status).toBe(401);
    const merchantHeaders = access(config.merchantToken);
    const merchantPath = "/merchant/orders/" + order.orderId;
    const issueInvoice = (branding: Record<string, unknown> = { title: "Sales invoice", brand: "<script>Brand</script>", layout: "compact" }) =>
      live.app.request(merchantPath + "/invoice", {
        method: "POST", headers: { ...merchantHeaders, ...json },
        body: JSON.stringify({ issuer: { name: "Fixture Merchant" }, buyer: { name: "Fixture Buyer" }, branding }),
      });
    expect((await issueInvoice()).status).toBe(409);
    const handoff = await live.app.request("/orders/" + order.orderId + "/stripe", { method: "POST", headers });
    expect(await handoff.json()).toEqual({ checkoutUrl: sessionFixture.url });
    expect((await live.app.request("/orders/" + order.orderId + "/rail", {
      method: "POST", headers: { ...headers, ...json }, body: '{"rail":"stellar"}',
    })).status).toBe(409);

    const webhook = (token = config.stripe!.webhookSecret, type = "checkout.session.completed") => {
      const body = JSON.stringify({
        type, livemode: false, account: stripeAccount,
        data: { object: { id: sessionId, metadata: { veridex_attempt: order.attempt.id } } },
      });
      const time = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", token).update(time + "." + body).digest("hex");
      return live.app.request("/stripe/webhook", {
        method: "POST", headers: { ...json, "Stripe-Signature": "t=" + time + ",v1=" + signature }, body,
      });
    };
    expect((await webhook("wrong")).status).toBe(401);
    expect((await webhook()).status).toBe(200);
    await live.maintain();
    expect((await store.view(order.orderId)).entitlement).toBeNull();

    // Simulate a lost Session-create reply. The signed event and Stripe's
    // canonical lookup can restore the reference from the frozen attempt.
    await pool.query("UPDATE checkout_attempts SET reference=NULL, checkout_url=NULL WHERE id=$1", [order.attempt.id]);
    Object.assign(sessionFixture, {
      status: "complete", payment_status: "paid", url: null,
      payment_intent: {
        status: "succeeded", currency: "usd", amount_received: 500,
        latest_charge: {
          status: "succeeded", paid: true, captured: true, amount_captured: 500,
          currency: "usd", created: Math.floor(Date.now() / 1000),
        },
      },
    });
    sessionFixture.amount_total = 499;
    expect((await webhook()).status).toBe(409);
    expect((await store.view(order.orderId)).entitlement).toBeNull();
    sessionFixture.amount_total = 500;
    expect((await Promise.all([webhook(), webhook(), webhook(undefined, "checkout.session.expired")]))
      .map((response) => response.status)).toEqual([200, 200, 200]);
    expect((await store.view(order.orderId)).status).toBe("paid");
    await Promise.all([runtime().maintain(), runtime().maintain()]);
    const view = await (await live.app.request("/orders/" + order.orderId, { headers })).json();
    expect(view.status).toBe("fulfilled");
    expect(view.entitlement).toEqual(config.data);
    expect(view.payments).toHaveLength(1);
    expect(await store.fulfill()).toBe(0);
    expect((await pool.query("SELECT count(*) FROM checkout_entitlements WHERE order_id=$1", [order.orderId])).rows[0].count).toBe("1");
    const merchant = await live.app.request("/merchant/orders", { headers: access(config.merchantToken) });
    expect((await merchant.json()).orders[0]).toMatchObject({ id: order.orderId, entitlement: null, fulfillmentCount: 1 });
    const refresh = await live.app.request("/merchant/orders/" + order.orderId + "/refresh-stripe", {
      method: "POST", headers: access(config.merchantToken),
    });
    expect(await refresh.json()).toMatchObject({ fulfilledAt: view.fulfilledAt, fulfillmentCount: 1 });
    const issued = await Promise.all([issueInvoice(), issueInvoice()]);
    expect(issued.map(({ status }) => status)).toEqual([200, 200]);
    const originalInvoice = await issued[0].json();
    expect(await issued[1].json()).toEqual(originalInvoice);
    expect(await (await issueInvoice({ title: "New template" })).json()).toEqual(originalInvoice);
    expect(originalInvoice).toMatchObject({
      schemaVersion: "veridex.checkout.document/v1", kind: "invoice", status: "paid",
      payment: { rail: "stripe", reference: sessionId }, totals: [{ currency: "USD", amount: "500", decimals: 2 }],
      lineItems: [{ sku: "data-pass", total: { currency: "USD", amount: "500", decimals: 2 } }],
    });
    expect(originalInvoice).not.toHaveProperty("entitlement");
    expect(originalInvoice).not.toHaveProperty("checkoutUrl");
    const buyerPath = "/orders/" + order.orderId + "/invoices";
    const originalDocumentPath = buyerPath + "/" + originalInvoice.id;
    expect((await live.app.request(originalDocumentPath)).status).toBe(401);
    const html = await live.app.request(originalDocumentPath + "?format=html", { headers });
    expect(html.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const originalMarkup = await html.text();
    expect(originalMarkup).toContain("5.00 USD");
    expect(originalMarkup).toContain("&lt;script&gt;Brand&lt;/script&gt;");
    expect(originalMarkup).not.toContain("<script>");
    const other = await newOrder("stellar");
    expect((await live.app.request("/orders/" + other.orderId + "/invoices/" + originalInvoice.id, {
      headers: access(other.buyerToken),
    })).status).toBe(404);

    const { latest_charge } = sessionFixture.payment_intent as { latest_charge: Record<string, unknown> };
    Object.assign(latest_charge, { id: "ch_fixture", amount_refunded: 130 });
    const refundRequests = await Promise.all([0, 1].map(() => live.app.request(
      "/merchant/orders/" + order.orderId + "/refresh-stripe",
      { method: "POST", headers: access(config.merchantToken) },
    )));
    for (const request of refundRequests) {
      expect(await request.json()).toMatchObject({ refundedAmountCents: "100", fulfilledAt: view.fulfilledAt, fulfillmentCount: 1 });
    }
    expect((await pool.query("SELECT count(*) FROM checkout_stripe_refunds WHERE order_id=$1", [order.orderId])).rows[0].count).toBe("1");
    const { documents } = await (await runtime().app.request(buyerPath, { headers })).json();
    expect(documents).toHaveLength(2);
    expect(documents[0]).toEqual(originalInvoice);
    expect(documents[1]).toMatchObject({
      kind: "credit_note", invoiceId: originalInvoice.id, status: "credited",
      refund: { reference: "re_partial" }, totals: [{ currency: "USD", amount: "100", decimals: 2 }],
    });
    const documentPage = await runtime().app.request(buyerPath + "/" + documents[1].id + "?format=html", { headers });
    const creditMarkup = await documentPage.text();
    expect(creditMarkup).toContain("1.00 USD");
    expect(creditMarkup).toContain(originalInvoice.id);
    expect(creditMarkup).toContain(documents[1].refund.reference);
    expect(BigInt(documents[0].totals[0].amount) - BigInt(documents[1].totals[0].amount)).toBe(400n);
    const unchanged = await runtime().app.request(originalDocumentPath + "?format=html", { headers });
    expect(await unchanged.text()).toBe(originalMarkup);
  });

  it("claims Stellar once and recovers the original authorization after a restart", async () => {
    const order = await newOrder("stripe");
    const headers = access(order.buyerToken);
    const switched = await live.app.request("/orders/" + order.orderId + "/rail", {
      method: "POST", headers: { ...headers, ...json }, body: '{"rail":"stellar"}',
    });
    const payment = await switched.json();
    const path = new URL(payment.attempt.paymentUrl).pathname.slice(scope.length);
    const challenge = await live.app.request(path, { headers });
    expect(challenge.status).toBe(402);
    const required = decodePaymentRequiredHeader(challenge.headers.get("PAYMENT-REQUIRED")!);
    const envelope = transferEnvelope(payment.quote.options.stellar.asset, BigInt(payment.quote.options.stellar.amount), 7342);
    const signed = encodePaymentSignatureHeader({
      x402Version: 2, resource: required.resource, accepted: required.accepts[0], payload: { transaction: envelope.toXDR() },
    });
    const submits = await Promise.all([
      live.app.request(path, { headers: { ...headers, "PAYMENT-SIGNATURE": signed } }),
      live.app.request(path, { headers: { ...headers, "PAYMENT-SIGNATURE": signed } }),
    ]);
    expect(submits.map((response) => response.status)).toContain(202);
    expect(settle).toHaveBeenCalledTimes(1);
    expect((await store.view(order.orderId)).status).toBe("unknown");
    expect(await store.fulfill()).toBe(0);

    setLedgerResult(paidHash, envelope, BigInt(payment.quote.options.stellar.amount) - 1n);
    await runtime().maintain();
    expect((await store.view(order.orderId)).status).toBe("unknown");
    setLedgerResult(paidHash, envelope, BigInt(payment.quote.options.stellar.amount));
    await pool.query("UPDATE checkout_attempts SET check_after=now() WHERE id=$1", [payment.attempt.id]);
    await runtime().maintain();
    expect((await store.view(order.orderId)).status).toBe("fulfilled");
    const reconcile = () => runtime().app.request("/merchant/stellar/" + payment.attempt.id + "/reconcile", {
      method: "POST", headers: { ...access(config.merchantToken), ...json }, body: JSON.stringify({ transactionHash: paidHash }),
    });
    expect((await Promise.all([reconcile(), reconcile()])).map((response) => response.status)).toEqual([200, 200]);
    await runtime().maintain();
    const paid = await live.app.request(path, { headers });
    expect(paid.status).toBe(200);
    expect(paid.headers.has("PAYMENT-RESPONSE")).toBe(true);
    expect((await paid.json()).payments).toHaveLength(1);
    expect(settle).toHaveBeenCalledTimes(1);
    const response = await live.app.request("/merchant/orders/" + order.orderId + "/invoice", {
      method: "POST", headers: { ...access(config.merchantToken), ...json },
      body: JSON.stringify({ issuer: { name: "Stellar Fixture Merchant" } }),
    });
    expect(response.status).toBe(200);
    const invoice = await response.json();
    expect(invoice).toMatchObject({
      payment: { rail: "stellar", network: "stellar:testnet", reference: paidHash },
      totals: [{ currency: "USDC", amount: "50000000", decimals: 7 }],
    });
    const view = await live.app.request("/orders/" + order.orderId + "/invoices/" + invoice.id + "?format=html", { headers });
    expect(await view.text()).toContain("5.0000000 USDC");
  });

  it("recovers a lost hash from a persisted cursor and converges after parallel worker and client retries", async () => {
    const order = await newOrder("stripe");
    const headers = access(order.buyerToken);
    const merchantHeaders = access(config.merchantToken);
    const switched = await live.app.request("/orders/" + order.orderId + "/rail", {
      method: "POST", headers: { ...headers, ...json }, body: '{"rail":"stellar"}',
    });
    const payment = await switched.json();
    const path = new URL(payment.attempt.paymentUrl).pathname.slice(scope.length);
    const challenge = await live.app.request(path, { headers });
    const required = decodePaymentRequiredHeader(challenge.headers.get("PAYMENT-REQUIRED")!);
    const terms = payment.quote.options.stellar;
    const originalHash = "a".repeat(64);
    const wrongHash = "b".repeat(64);
    const amount = BigInt(terms.amount);
    const envelope = transferEnvelope(terms.asset, amount, 17433);
    const signature = encodePaymentSignatureHeader({
      x402Version: 2, resource: required.resource, accepted: required.accepts[0], payload: { transaction: envelope.toXDR() },
    });
    const submit = (target = live) => target.app.request(path, { headers: { ...headers, "PAYMENT-SIGNATURE": signature } });
    const oldCallCount = settle.mock.calls.length;
    settle.mockImplementationOnce(async () => {
      setLedgerResult(originalHash, envelope, amount);
      throw new Error("Gateway lost the settlement response after broadcast");
    });
    expect((await submit()).status).toBe(202);
    // If the Gateway process dies, its catch/markUnknown code never runs.
    // Restore the durable pending state left by that failure point.
    await pool.query(
      "UPDATE checkout_attempts SET state='pending', started_at=started_at-interval '3 minutes' WHERE id=$1",
      [payment.attempt.id],
    );
    await store.markInterruptedStellarAttempts();
    const queueBefore = await runtime().app.request("/merchant/reconciliation?q=" + order.orderId, { headers: merchantHeaders });
    expect((await queueBefore.json()).orders).toMatchObject([{
      id: order.orderId, reconciliationReason: "searching_stellar", attempt: { reference: null }, fulfillmentCount: 0,
    }]);

    // A different payment has identical transfer terms and a different authorization nonce.
    setLedgerResult(wrongHash, transferEnvelope(terms.asset, amount, 17434), amount);
    const event = (txHash: string) => ({ txHash, ledger: 44 } as rpc.Api.EventResponse);
    getEvents.mockResolvedValueOnce({
      ...retention, cursor: "first-page", events: Array.from({ length: 8 }, () => event(wrongHash)),
    });
    await pool.query("UPDATE checkout_attempts SET check_after=now() WHERE id=$1", [payment.attempt.id]);
    await runtime().maintain();
    expect(getEvents.mock.lastCall?.[0]).toMatchObject({
      startLedger: 42, limit: 8, filters: [{ contractIds: [terms.asset] }],
    });
    expect(await store.getAttempt(payment.attempt.id)).toMatchObject({ scanCursor: "first-page", reference: null });

    // The event index can expose a hash before its receipt. Never skip that page.
    getEvents.mockResolvedValueOnce({ ...retention, cursor: "next-page", events: [event("c".repeat(64))] });
    await pool.query("UPDATE checkout_attempts SET check_after=now() WHERE id=$1", [payment.attempt.id]);
    await runtime().maintain();
    expect(await store.getAttempt(payment.attempt.id)).toMatchObject({ scanCursor: "first-page", reference: null });

    getEvents.mockResolvedValueOnce({ ...retention, cursor: "next-page", events: [event(originalHash)] });
    await pool.query("UPDATE checkout_attempts SET check_after=now() WHERE id=$1", [payment.attempt.id]);
    await Promise.all([runtime().maintain(), runtime().maintain(), submit(runtime())]);
    expect(getEvents.mock.lastCall?.[0]).toMatchObject({ cursor: "first-page" });
    const beforeRetry = await store.view(order.orderId);
    expect(beforeRetry).toMatchObject({ status: "fulfilled", fulfillmentCount: 1, payments: [{ reference: originalHash }] });
    const retries = await Promise.all([submit(runtime()), submit(runtime())]);
    expect(retries.map(({ status }) => status)).toEqual([200, 200]);
    expect(settle.mock.calls.length).toBe(oldCallCount + 1);
    const counts = await pool.query(`
      SELECT
        (SELECT count(*) FROM checkout_payments WHERE attempt_id=$1 AND disposition='accepted') AS payments,
        (SELECT count(*) FROM checkout_fulfillment_jobs WHERE order_id=$2 AND fulfilled_at IS NOT NULL) AS jobs,
        (SELECT count(*) FROM checkout_entitlements WHERE order_id=$2) AS entitlements
    `, [payment.attempt.id, order.orderId]);
    expect(counts.rows[0]).toEqual({ payments: "1", jobs: "1", entitlements: "1" });

    const detail = "/merchant/orders/" + order.orderId;
    expect((await live.app.request(detail)).status).toBe(401);
    const foreign = createCheckout({ ...config, offer: { ...config.offer, merchantId: "foreign-merchant" } },
      store, resourceServer, { stripeFetch });
    expect((await foreign.app.request(detail, { headers: merchantHeaders })).status).toBe(404);
    const response = await live.app.request(detail, { headers: merchantHeaders });
    const merchant = await response.json();
    expect(merchant.order).toMatchObject({ entitlement: null, fulfilledAt: beforeRetry.fulfilledAt.toISOString(), fulfillmentCount: 1 });
    expect(merchant.timeline.filter((event: { type: string }) => event.type === "entitlement_granted")).toHaveLength(1);
    expect(merchant.timeline.map((event: { type: string }) => event.type)).toContain("attempt_closed");
    const found = await live.app.request("/merchant/orders?q=" + originalHash, { headers: merchantHeaders });
    expect((await found.json()).orders.map(({ id }: { id: string }) => id)).toEqual([order.orderId]);
    const first = await live.app.request("/merchant/orders?limit=1", { headers: merchantHeaders });
    const firstPage = await first.json();
    const second = await live.app.request("/merchant/orders?limit=1&before=" + firstPage.nextCursor, { headers: merchantHeaders });
    const secondPage = await second.json();
    expect(secondPage.orders).toHaveLength(1);
    expect(secondPage.orders[0].id).not.toBe(firstPage.orders[0].id);
    const queueAfter = await live.app.request("/merchant/reconciliation?q=" + order.orderId, { headers: merchantHeaders });
    expect((await queueAfter.json()).orders).toEqual([]);
  });

  it("surfaces a pruned ledger range in the merchant queue without another submission", async () => {
    const order = await newOrder("stellar");
    const current = await store.order(order.orderId);
    const attempt = await store.claim(current.id, current.activeAttemptId, { payer, authorizationId: "pruned-fixture", scanLedger: 1 });
    await store.markUnknown(attempt.id);
    const rpcCalls = getEvents.mock.calls.length;
    const submissions = settle.mock.calls.length;
    await runtime().maintain();
    expect(getEvents.mock.calls).toHaveLength(rpcCalls);
    expect(settle.mock.calls).toHaveLength(submissions);
    const response = await live.app.request("/merchant/reconciliation?q=" + current.id, { headers: access(config.merchantToken) });
    expect((await response.json()).orders[0]).toMatchObject({
      reconciliationReason: "rpc_history_no_longer_retained", fulfillmentCount: 0,
    });
  });

  it("records a late settlement for reconciliation and never grants the data pass", async () => {
    const order = await newOrder("stellar");
    const created = await store.order(order.orderId);
    const claimed = await store.claim(created.id, created.activeAttemptId, { payer, authorizationId: "late-fixture" });
    const reference = "e".repeat(64);
    await store.bindReference(claimed, reference);
    await store.recordPayment(claimed, {
      rail: "stellar", reference, settledAt: new Date(Date.parse(created.quote.expiresAt) + 1000),
    });
    await runtime().maintain();
    expect(await store.view(created.id)).toMatchObject({
      status: "reconciliation", entitlement: null,
      payments: [{ disposition: "reconciliation", reference }],
    });
  });

  async function newOrder(rail: string) {
    const result = await live.app.request("/orders", {
      method: "POST", headers: { ...access(config.pilotToken), ...json, "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ rail, offerId: "data-pass", offerVersion: "v1" }),
    });
    expect(result.status).toBe(200);
    return result.json();
  }

  function setLedgerResult(reference: string, envelope: ReturnType<typeof transferEnvelope>, amount: bigint) {
    const address = Address.fromString(config.offer.options.stellar.asset).toScAddress();
    const event = new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: address.contractId(),
      type: xdr.ContractEventType.contract(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({
        topics: [nativeToScVal("transfer", { type: "symbol" }), Address.fromString(payer).toScVal(), Address.fromString(seller).toScVal()],
        data: nativeToScVal(amount, { type: "i128" }),
      })),
    });
    tx.set(reference, {
      status: rpc.Api.GetTransactionStatus.SUCCESS, txHash: reference,
      createdAt: String(Math.floor(Date.now() / 1000)) as unknown as number, envelopeXdr: envelope.toEnvelope(),
      events: { contractEventsXdr: [[event]] },
    } as rpc.Api.GetSuccessfulTransactionResponse);
  }
});

function transferEnvelope(asset: string, amount: bigint, nonce: number) {
  const call = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(asset).toScAddress(),
    functionName: "transfer",
    args: [Address.fromString(payer).toScVal(), Address.fromString(seller).toScVal(), nativeToScVal(amount, { type: "i128" })],
  });
  const authorization = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(payer).toScAddress(),
      nonce: xdr.Int64.fromString(String(nonce)),
      signatureExpirationLedger: 100,
      signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
  return new TransactionBuilder(new Account(payer, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [authorization] }))
    .setTimeout(60).build();
}
