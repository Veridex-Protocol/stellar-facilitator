import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { rpc } from "@stellar/stellar-sdk";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { x402ResourceServer } from "@x402/core/server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { CheckoutError, railSchema, validToken, type Attempt, type CheckoutConfig, type Order } from "./model.js";
import { CheckoutStore } from "./store.js";
import { StellarCheckout, stellarHash } from "./stellar.js";
import { StripeCheckout, stripeEvent } from "./stripe.js";
import { fetchThroughStripeCli } from "./stripe-cli.js";
import { invoiceInput, invoiceJsonSchema, renderInvoice } from "./invoice.js";
import { merchantPage } from "./merchant.js";

const orderInput = z.object({ offerId: z.literal("data-pass"), offerVersion: z.string(), rail: railSchema, referral: z.string().max(160).optional() }).strict();
const railInput = z.object({ rail: railSchema }).strict();
const hashInput = z.object({ transactionHash: z.string().regex(stellarHash) }).strict();
const uuid = z.uuid();

export function createCheckout(config: CheckoutConfig, store: CheckoutStore, resourceServer: x402ResourceServer, options: {
  stripeFetch?: typeof fetch;
  ledger?: Pick<rpc.Server, "getTransaction" | "getLatestLedger" | "getHealth" | "getEvents">;
} = {}) {
  const app = new Hono();
  const stripe = config.stripe && new StripeCheckout(config.stripe.key,
    options.stripeFetch ?? (config.stripe.transport === "cli" ? fetchThroughStripeCli : undefined));
  const stellar = new StellarCheckout(resourceServer, options.ledger ?? new rpc.Server(config.rpcUrl, { timeout: 8 }));
  let working = false;
  const report = (error: unknown) => {
    console.error("Checkout operation failed", error instanceof CheckoutError ? error.code : "internal_error");
  };

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    await next();
  });
  app.use("*", bodyLimit({
    maxSize: 256_000,
    onError: (c) => c.json({ code: "checkout_body_too_large" }, 413),
  }));
  app.onError((error, c) => {
    if (error instanceof CheckoutError) return c.json({ code: error.code }, error.status);
    report(error);
    return c.json({ code: "checkout_unavailable" }, 503);
  });

  const sign = (value: string) => createHmac("sha256", config.tokenSecret).update(value).digest("base64url");
  const buyerToken = (id: string) => sign("order:" + id);
  const requireToken = (c: Context, token: string) => {
    if (!validToken(c.req.header("Authorization"), "Bearer " + token)) throw new CheckoutError("unauthorized", 401);
  };
  const buyerOrder = async (c: Context, id: string) => {
    requireToken(c, buyerToken(id));
    const order = await store.order(id);
    assertMerchant(order);
    return order;
  };
  const assertMerchant = (order: Order) => {
    if (order.quote.merchantId !== config.offer.merchantId) throw new CheckoutError("order_not_found", 404);
  };
  const referralToken = (timestamp: string) => {
    return sign("bazaar:" + config.offer.merchantId + ":" + config.offer.offerVersion + ":" + timestamp);
  };

  app.get("/offers", (c) => {
    const q = c.req.query("q")?.trim().toLowerCase();
    const rail = c.req.query("rail");
    if (rail && !railSchema.safeParse(rail).success) throw new CheckoutError("invalid_checkout_rail", 400);
    if ((rail === "stripe" && !config.offer.options.stripe) ||
        (q && ![config.offer.title, config.offer.offerId].some((value) => value.toLowerCase().includes(q)))) {
      return c.json({ offers: [] });
    }
    const ts = String(Date.now());
    return c.json({
      offers: [{
        ...config.offer,
        environment: "test",
        checkoutUrl: config.baseUrl + "/v1/checkout/orders",
        referral: ts + "." + referralToken(ts),
        paymentOptions: [
          ...(config.offer.options.stripe ? [{ rail: "stripe", action: "buyer_handoff_required" }] : []),
          { rail: "stellar", action: "agent_can_pay" },
        ],
      }],
    });
  });

  app.post("/orders", async (c) => {
    requireToken(c, config.pilotToken);
    const requestKey = readId(c.req.header("Idempotency-Key"));
    const input = await json(c, orderInput);
    const existing = await store.findOrderByKey(config.offer.merchantId, requestKey);
    if (existing) {
      store.assertSameRequest(existing, input);
      const attempt = await store.getAttempt(existing.activeAttemptId);
      return c.json({ ...orderResponse(existing, attempt), buyerToken: buyerToken(existing.id) });
    }
    if (input.offerVersion !== config.offer.offerVersion) throw new CheckoutError("offer_version_changed", 409);
    if (input.rail === "stripe" && !config.offer.options.stripe) throw new CheckoutError("stripe_not_configured", 409);
    const now = Date.now();
    if (input.referral) {
      const [ts, signature, extra] = input.referral.split(".");
      if (extra !== undefined || !/^\d{13}$/.test(ts) || Number(ts) > now || now - Number(ts) > 30 * 60_000 ||
          !validToken(signature, referralToken(ts))) throw new CheckoutError("invalid_bazaar_referral", 400);
    }
    const quote = {
      ...config.offer,
      quoteId: randomUUID(),
      baseUrl: config.baseUrl,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date((Math.floor(now / 1000) + 90 * 60) * 1000).toISOString(),
    };
    const { order, attempt } = await store.create(requestKey, input.rail, quote, config.data, input.referral);
    return c.json({ ...orderResponse(order, attempt), buyerToken: buyerToken(order.id) });
  });

  app.get("/orders/:id", async (c) => {
    const order = await buyerOrder(c, readId(c.req.param("id")));
    return c.json(await store.view(order.id));
  });

  app.get("/invoice-schema", (c) => c.json(invoiceJsonSchema));

  const invoiceById = async (c: Context, orderId: string) => {
    const format = c.req.query("format") ?? "json";
    if (format !== "html" && format !== "json") throw new CheckoutError("invalid_invoice_format", 400);
    const [document] = await store.invoiceDocuments(orderId, readId(c.req.param("documentId")));
    if (!document) throw new CheckoutError("invoice_document_not_found", 404);
    if (format === "json") return c.json(document);
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    return c.html(renderInvoice(document));
  };

  app.get("/orders/:id/invoices", async (c) => {
    const order = await buyerOrder(c, readId(c.req.param("id")));
    return c.json({ documents: await store.invoiceDocuments(order.id) });
  });
  app.get("/orders/:id/invoices/:documentId", async (c) => {
    const order = await buyerOrder(c, readId(c.req.param("id")));
    return invoiceById(c, order.id);
  });

  app.post("/orders/:id/rail", async (c) => {
    const order = await buyerOrder(c, readId(c.req.param("id")));
    const input = await json(c, railInput);
    if (input.rail === "stripe" && (!stripe || !order.quote.options.stripe)) throw new CheckoutError("stripe_not_configured", 409);
    return c.json(orderResponse(order, await store.switchRail(order.id, input.rail)));
  });

  app.post("/orders/:id/stripe", async (c) => {
    if (!stripe) throw new CheckoutError("stripe_not_configured", 409);
    const order = await buyerOrder(c, readId(c.req.param("id")));
    let attempt = await store.getAttempt(order.activeAttemptId);
    if (attempt.rail !== "stripe" || !["open", "pending", "unknown"].includes(attempt.state) ||
        Date.parse(order.quote.expiresAt) <= Date.now()) throw new CheckoutError("stripe_attempt_unavailable", 409);
    if (attempt.checkoutUrl) return c.json({ checkoutUrl: attempt.checkoutUrl });
    if (attempt.state === "open") {
      if (Date.parse(order.quote.expiresAt) - Date.now() < 31 * 60_000) throw new CheckoutError("stripe_session_window_closed", 409);
      attempt = await store.claim(order.id, attempt.id);
    }
    try {
      const session = await stripe.start(order, attempt);
      await store.bindReference(attempt, session.reference, session.url);
      return c.json({ checkoutUrl: session.url });
    } catch (error) {
      await store.markUnknown(attempt.id);
      throw error;
    }
  });

  app.post("/stripe/webhook", async (c) => {
    const stripeConfig = config.stripe;
    const currentTerms = config.offer.options.stripe;
    if (!stripeConfig || !currentTerms) throw new CheckoutError("stripe_not_configured", 404);
    const raw = new Uint8Array(await c.req.arrayBuffer());
    const event = stripeEvent(raw, c.req.header("Stripe-Signature"), stripeConfig.webhookSecret);
    const expectedEventAccount = currentTerms.accountMode === "direct" ? undefined : currentTerms.account;
    if (!event || event.account !== expectedEventAccount) return c.json({ received: true });
    const attempt = await store.findAttempt(event.attemptId);
    if (!attempt || attempt.rail !== "stripe" || !attempt.startedAt) return c.json({ received: true });
    const order = await store.order(attempt.orderId);
    assertMerchant(order);
    if (order.quote.options.stripe?.account !== currentTerms.account ||
        (order.quote.options.stripe.accountMode ?? "connect") !== (currentTerms.accountMode ?? "connect")) {
      return c.json({ received: true });
    }
    await inspectStripe(order, attempt, event.sessionId);
    return c.json({ received: true });
  });

  app.get("/stellar/:attemptId", async (c) => {
    const attempt = await store.getAttempt(readId(c.req.param("attemptId")));
    const order = await buyerOrder(c, attempt.orderId);
    if (attempt.rail !== "stellar" || attempt.id !== order.activeAttemptId || attempt.state === "closed") {
      throw new CheckoutError("stellar_attempt_unavailable", 409);
    }
    if (attempt.state === "accepted") {
      c.header("PAYMENT-RESPONSE", encodePaymentResponseHeader({
        success: true, transaction: attempt.reference!, network: "stellar:testnet", payer: attempt.payer ?? undefined,
      }));
      return c.json(await store.view(order.id));
    }
    if (attempt.state !== "open") return c.json(await store.view(order.id), attempt.state === "late" ? 409 : 202);
    if (Date.parse(order.quote.expiresAt) <= Date.now()) throw new CheckoutError("quote_expired", 409);
    const signature = c.req.header("PAYMENT-SIGNATURE");
    if (!signature) {
      const challenge = await stellar.challenge(order, attempt);
      c.header("PAYMENT-REQUIRED", encodePaymentRequiredHeader(challenge));
      return c.json(challenge, 402);
    }
    let payload;
    try {
      payload = decodePaymentSignatureHeader(signature);
    } catch {
      throw new CheckoutError("invalid_stellar_authorization", 400);
    }
    const { requirements, ...authorization } = await stellar.verify(order, attempt, payload);
    const claimed = await store.claim(order.id, attempt.id, authorization);
    // The claim commits before calling the facilitator. Recovery only reads the ledger.
    try {
      const settled = await resourceServer.settlePayment(payload, requirements);
      const reference = settled.transaction?.toLowerCase();
      if (settled.network === "stellar:testnet" && reference && stellarHash.test(reference)) {
        await store.bindReference(claimed, reference);
        const proof = await stellar.inspect(order, claimed, reference);
        if (proof) await store.recordPayment(claimed, proof);
      }
    } catch (error) {
      report(error);
    }
    const current = await store.getAttempt(claimed.id);
    if (current.state === "accepted") {
      c.header("PAYMENT-RESPONSE", encodePaymentResponseHeader({
        success: true, transaction: current.reference!, network: "stellar:testnet", payer: current.payer ?? undefined,
      }));
      return c.json(await store.view(order.id));
    }
    if (current.state === "late") return c.json(await store.view(order.id), 409);
    await store.markUnknown(claimed.id);
    return c.json(await store.view(order.id), 202);
  });

  app.get("/return/:outcome", (c) => {
    const completed = c.req.param("outcome") === "success";
    return c.html("<!doctype html><html lang=en><meta charset=utf-8><title>Veridex Checkout</title><h1>Veridex Checkout</h1><p>" +
      (completed ? "Return to the buyer app to check payment and delivery." : "Checkout was closed. Return to the buyer app for order status.") +
      "</p></html>");
  });

  app.get("/merchant", (c) => {
    const nonce = randomBytes(24).toString("base64");
    c.header("Content-Security-Policy", "default-src 'none'; script-src 'nonce-" + nonce + "'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    return c.html(merchantPage(nonce));
  });
  const merchantFilters = z.object({
    q: z.string().trim().min(1).max(160).optional(),
    before: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30),
  });
  const merchantList = async (c: Context, queue = false) => {
    requireToken(c, config.merchantToken);
    const filters = merchantFilters.safeParse(c.req.query());
    if (!filters.success) throw new CheckoutError("invalid_merchant_filters", 400);
    const q = filters.data.q;
    return c.json(await store.merchantOrders(config.offer.merchantId, {
      ...filters.data,
      q: q && (stellarHash.test(q.toLowerCase()) || uuid.safeParse(q).success) ? q.toLowerCase() : q,
      queue,
    }));
  };
  app.get("/merchant/orders", (c) => merchantList(c));
  app.get("/merchant/reconciliation", (c) => merchantList(c, true));
  app.get("/merchant/orders/:id", async (c) => {
    requireToken(c, config.merchantToken);
    return c.json(await store.merchantTimeline(config.offer.merchantId, readId(c.req.param("id"))));
  });
  app.post("/merchant/orders/:id/invoice", async (c) => {
    requireToken(c, config.merchantToken);
    const id = readId(c.req.param("id"));
    return c.json(await store.issueInvoice(config.offer.merchantId, id, await json(c, invoiceInput)));
  });
  const merchantInvoiceOrder = async (c: Context) => {
    requireToken(c, config.merchantToken);
    const order = await store.order(readId(c.req.param("id")));
    assertMerchant(order);
    return order;
  };
  app.get("/merchant/orders/:id/invoices", async (c) => {
    const order = await merchantInvoiceOrder(c);
    return c.json({ documents: await store.invoiceDocuments(order.id) });
  });
  app.get("/merchant/orders/:id/invoices/:documentId", async (c) => {
    const order = await merchantInvoiceOrder(c);
    return invoiceById(c, order.id);
  });
  app.post("/merchant/orders/:id/refresh-stripe", async (c) => {
    requireToken(c, config.merchantToken);
    const order = await store.order(readId(c.req.param("id")));
    assertMerchant(order);
    const attempt = await store.getAttempt(order.activeAttemptId);
    if (attempt.rail !== "stripe" || !attempt.reference) throw new CheckoutError("stripe_attempt_not_started", 409);
    await store.recordMerchantRecheck(attempt, "refresh_stripe");
    await inspectStripe(order, attempt, attempt.reference, true);
    return c.json(await store.view(order.id, true));
  });
  app.post("/merchant/stellar/:id/reconcile", async (c) => {
    requireToken(c, config.merchantToken);
    const attempt = await store.getAttempt(readId(c.req.param("id")));
    const order = await store.order(attempt.orderId);
    assertMerchant(order);
    if (attempt.rail !== "stellar" || !attempt.authorizationId) throw new CheckoutError("stellar_attempt_not_started", 409);
    const { transactionHash } = await json(c, hashInput);
    await store.recordMerchantRecheck(attempt, "link_stellar_transaction");
    const proof = await stellar.inspect(order, attempt, transactionHash);
    if (!proof) throw new CheckoutError("stellar_transaction_unconfirmed", 409);
    await store.recordPayment(attempt, proof, true);
    return c.json(await store.view(order.id, true));
  });

  async function inspectStripe(order: Order, attempt: Attempt, reference: string, readRefunds = false) {
    if (!stripe) throw new CheckoutError("stripe_not_configured", 409);
    const result = await stripe.inspect(order, attempt, reference, readRefunds);
    await store.bindReference(attempt, reference);
    if (result.proof) await store.recordPayment(attempt, result.proof);
    else if (result.expired) await store.closeExpiredStripeAttempt(attempt.id);
    if (result.refunds?.length) await store.recordStripeRefunds(attempt, result.refunds);
  }

  async function maintain() {
    if (working) return;
    working = true;
    try {
      await store.fulfill();
      await store.markInterruptedStellarAttempts();
      await Promise.all((await store.dueAttempts(config.offer.merchantId)).map(async (attempt) => {
        try {
          const order = await store.order(attempt.orderId);
          const reference = attempt.reference;
          if (order.quote.merchantId !== config.offer.merchantId) return;
          if (!reference) {
            const recovered = await stellar.recover(order, attempt);
            if (recovered.proof) await store.recordPayment(attempt, recovered.proof, true);
            else if (recovered.progress) await store.advanceStellarScan(attempt, recovered.progress);
          } else if (attempt.rail === "stripe") await inspectStripe(order, attempt, reference);
          else {
            const proof = await stellar.inspect(order, attempt, reference);
            if (proof) await store.recordPayment(attempt, proof);
          }
        } catch (error) {
          if (attempt.rail === "stellar" && !attempt.reference) {
            await store.noteStellarScanError(attempt.id).catch(report);
          }
          report(error);
        }
      }));
      await store.fulfill();
    } finally {
      working = false;
    }
  }

  return { app, maintain, report };
}

function orderResponse(order: Order, attempt: Attempt) {
  const root = order.quote.baseUrl + "/v1/checkout";
  return {
    orderId: order.id,
    attributionId: order.attributionId,
    quote: order.quote,
    statusUrl: root + "/orders/" + order.id,
    attempt: {
      id: attempt.id, rail: attempt.rail, state: attempt.state,
      paymentUrl: attempt.rail === "stellar" ? root + "/stellar/" + attempt.id : root + "/orders/" + order.id + "/stripe",
    },
  };
}

function readId(value: string | undefined) {
  const result = uuid.safeParse(value);
  if (!result.success) throw new CheckoutError("invalid_checkout_id", 400);
  return result.data.toLowerCase();
}

async function json<T>(c: Context, schema: z.ZodType<T>) {
  const result = schema.safeParse(await c.req.json().catch(() => null));
  if (!result.success) throw new CheckoutError("invalid_checkout_request", 400);
  return result.data;
}
