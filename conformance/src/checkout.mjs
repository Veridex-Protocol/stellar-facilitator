// Run against a configured pilot. This script submits testnet value only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { rpc } from "@stellar/stellar-sdk";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const env = process.env;
const flags = process.argv.slice(2);
const rails = flags.includes("--stellar") ? ["stellar"] : flags.includes("--stripe") ? ["stripe"] : ["stellar", "stripe"];
const gateway = new URL(env.CHECKOUT_BASE_URL ?? "http://localhost:3005").origin;
const bazaar = new URL(env.CHECKOUT_PROOF_BAZAAR_URL ?? "http://localhost:3001").origin;
const pilot = required("CHECKOUT_PILOT_TOKEN");
const merchant = required("CHECKOUT_MERCHANT_TOKEN");
const horizon = new rpc.Server("https://soroban-testnet.stellar.org", { timeout: 10 });
const offerList = await read(bazaar + "/discovery/offers?q=pass");
const matches = offerList.offers.filter((offer) => new URL(offer.checkoutUrl).origin === gateway &&
  offer.offerId === "data-pass" && offer.environment === "test");
assert.equal(matches.length, 1, "Expected exactly one matching pilot offer");
const [offer] = matches;
assert(rails.every((rail) => offer.options[rail]), "The Bazaar offer must advertise all requested rails before payment");
const results = {};
const errors = {};

for (const rail of rails) {
  try {
    const initial = await createOrder(rail);
    if (rail === "stripe") {
      const handoff = await read(initial.attempt.paymentUrl, { method: "POST", headers: auth(initial.buyerToken) });
      assert.equal(new URL(handoff.checkoutUrl).origin, "https://checkout.stripe.com");
      console.error("Complete this Stripe test-mode Checkout using a Stripe test card:");
      console.error(handoff.checkoutUrl);
    }

    let replay;
    if (rail === "stellar") {
      const terms = initial.quote.options.stellar;
      assert.equal(terms.network, "stellar:testnet");
      assert.equal(terms.asset, USDC_TESTNET_ADDRESS);
      assert.equal(terms.payTo, env.CHECKOUT_SELLER_ADDRESS || required("SELLER_ADDRESS"));
      const max = BigInt(env.CHECKOUT_PROOF_MAX_USDC_ATOMIC ?? "50000000");
      assert(BigInt(terms.amount) > 0n && BigInt(terms.amount) <= max, "Offer exceeds the testnet proof spending cap");
      const client = new x402Client().register("stellar:testnet",
        new ExactStellarScheme(createEd25519Signer(required("BUYER_SECRET_KEY"), "stellar:testnet")),
      ).registerPolicy((_version, requirements) => requirements.filter((entry) =>
        entry.network === terms.network && entry.scheme === "exact" && entry.asset === terms.asset &&
        entry.payTo === terms.payTo && entry.amount === terms.amount));
      const payingFetch = wrapFetchWithPayment((input, init) => {
        const request = new Request(input, { ...init, redirect: "error", signal: AbortSignal.timeout(100_000) });
        if (request.headers.has("PAYMENT-SIGNATURE")) replay = request.clone();
        return fetch(request);
      }, client);
      let response;
      try {
        response = await payingFetch(initial.attempt.paymentUrl, { headers: auth(initial.buyerToken) });
      } catch (error) {
        if (!replay) throw new Error("Stellar authorization could not be constructed: " + error.message);
      }
      if (response) assert([200, 202].includes(response.status), "Stellar payment route returned HTTP " + response.status);
      assert(replay, "The stock client did not submit a Stellar authorization");
    }

    const fulfilled = await waitForDelivery(initial);
    const proof = fulfilled.payments[0];
    if (rail === "stellar") {
      assert(/^[0-9a-f]{64}$/.test(proof.reference), "Stellar payment reference must be a hash");
      const status = await horizon.getTransaction(proof.reference);
      assert.equal(status.status, rpc.Api.GetTransactionStatus.SUCCESS);
      const retry = await fetch(replay);
      assert.equal(retry.status, 200);
    } else {
      // Re-read verified provider state using the merchant endpoint. This is
      // the same code path as delivered webhooks and does not create a payment.
      const verified = await read(gateway + "/v1/checkout/merchant/orders/" + initial.orderId + "/refresh-stripe",
        { method: "POST", headers: auth(merchant) });
      assert.equal(verified.fulfilledAt, fulfilled.fulfilledAt);
    }

    const after = await read(initial.statusUrl, { headers: auth(initial.buyerToken) });
    assert.equal(after.fulfilledAt, fulfilled.fulfilledAt);
    assert(isDeepStrictEqual(after.payments, fulfilled.payments), "Payment records changed after retry");
    assert(isDeepStrictEqual(after.entitlement, fulfilled.entitlement), "Fulfillment content changed after retry");
    const merchantView = await read(gateway + "/v1/checkout/merchant/orders", { headers: auth(merchant) });
    const row = merchantView.orders.find(({ id }) => id === initial.orderId);
    assert(row, "Order must appear in the merchant view");
    assert.equal(row.attributionId, initial.attributionId);
    assert.equal(row.quote.offerId, offer.offerId);
    assert.equal(row.quote.offerVersion, offer.offerVersion);
    assert.equal(row.status, "fulfilled");
    assert.equal(row.fulfilledAt, fulfilled.fulfilledAt);
    assert(isDeepStrictEqual(row.payments, fulfilled.payments), "Merchant payment records differ from the buyer's");
    assert.equal(row.entitlement, null);
    results[rail] = {
      orderId: initial.orderId,
      amount: initial.quote.options[rail].amount,
      currency: initial.quote.options[rail].currency,
      paymentReference: rail === "stellar" ? proof.reference : undefined,
      providerPaymentConfirmed: true,
      fulfilledAt: row.fulfilledAt,
      paymentCount: row.payments.length,
      fulfillmentCount: row.fulfillmentCount,
      merchantViewVerified: true,
      retryReusedDelivery: true,
    };
    console.error(rail + " payment and retry verified for order " + initial.orderId);
  } catch (error) {
    errors[rail] = error.message;
    console.error(rail + " proof failed: " + error.message);
  }
}

let sameMerchantViewVerified = false;
if (rails.length === 2 && Object.keys(results).length === 2) {
  try {
    const { orders } = await read(gateway + "/v1/checkout/merchant/orders", { headers: auth(merchant) });
    assert.notEqual(results.stellar.orderId, results.stripe.orderId);
    for (const rail of rails) {
      const row = orders.find(({ id }) => id === results[rail].orderId);
      assert(
        row?.quote.offerId === offer.offerId && row.quote.offerVersion === offer.offerVersion &&
        row.attempt.rail === rail && row.status === "fulfilled" &&
        row.fulfilledAt === results[rail].fulfilledAt && row.fulfillmentCount === 1 && row.payments.length === 1,
        rail + " order was not fulfilled once in the shared merchant view",
      );
    }
    sameMerchantViewVerified = true;
  } catch (error) {
    errors.merchantView = error.message;
  }
}

const report = {
  schema: "veridex.checkout-proof/v1",
  environment: "test", offer: { id: offer.offerId, version: offer.offerVersion },
  results, sameMerchantViewVerified, errors, generatedAt: new Date().toISOString(),
};
if (env.CHECKOUT_PROOF_REPORT) await writeFile(env.CHECKOUT_PROOF_REPORT, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
if (Object.keys(errors).length) process.exitCode = 1;

async function createOrder(rail) {
  const key = randomUUID();
  const options = {
    method: "POST", headers: { ...auth(pilot), "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ offerId: offer.offerId, offerVersion: offer.offerVersion, referral: offer.referral, rail }),
  };
  const order = await read(gateway + "/v1/checkout/orders", options);
  assert(order.quote.offerId === offer.offerId && order.quote.offerVersion === offer.offerVersion &&
    isDeepStrictEqual(order.quote.options, offer.options), "The order quote differs from the Bazaar offer");
  const duplicate = await read(gateway + "/v1/checkout/orders", options);
  assert.equal(duplicate.orderId, order.orderId);
  assert.equal(duplicate.attempt.id, order.attempt.id);
  assert.equal(new URL(order.attempt.paymentUrl).origin, gateway);
  assert.equal(new URL(order.statusUrl).origin, gateway);
  return order;
}

async function waitForDelivery(initial) {
  const until = Date.now() + (initial.attempt.rail === "stripe" ? 480_000 : 120_000);
  while (Date.now() < until) {
    const order = await read(initial.statusUrl, { headers: auth(initial.buyerToken) });
    if (order.status === "fulfilled") {
      assert.equal(order.payments.length, 1);
      assert.equal(order.fulfillmentCount, 1);
      assert.equal(order.payments[0].disposition, "accepted");
      assert.equal(order.payments[0].rail, initial.attempt.rail);
      assert(order.entitlement && order.fulfilledAt, "Fulfilled order must have a data pass");
      return order;
    }
    if (["expired", "reconciliation"].includes(order.status)) throw new Error("Order ended in " + order.status);
    await sleep(2_000);
  }
  throw new Error("Timed out waiting for delivery for order " + initial.orderId);
}

function auth(token) { return { Authorization: "Bearer " + token }; }
function required(key) { if (!env[key]) throw new Error(key + " is required"); return env[key]; }
async function read(url, options = {}) {
  const res = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15_000) });
  assert(res.ok, new URL(url).pathname + " returned HTTP " + res.status);
  return res.json();
}
