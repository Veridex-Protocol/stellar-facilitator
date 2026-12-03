import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkStellarTerms, replayStellar, submitStellar, verifyStellarTransaction,
  type StellarCheckoutAttempt, type StellarTerms,
} from "./checkout-stellar.js";

interface Offer {
  environment: string;
  offerId: string;
  offerVersion: string;
  merchantId: string;
  checkoutUrl: string;
  referral: string;
  options: { stellar: StellarTerms };
}

interface BuyerOrder extends StellarCheckoutAttempt {
  orderId: string;
  statusUrl: string;
  attributionId: string;
  attempt: StellarCheckoutAttempt["attempt"] & { id: string; rail: string };
  quote: Pick<Offer, "offerId" | "offerVersion" | "merchantId" | "options">;
}

interface OrderView {
  id: string;
  attributionId: string;
  quote: BuyerOrder["quote"];
  status: string;
  fulfillmentCount: number;
  fulfilledAt: string;
  entitlement: unknown;
  payments: Array<{ disposition: string; rail: string; reference: string }>;
}

interface RunState {
  gateway: string;
  bazaar: string;
  offer: Offer;
  key: string;
}

const env = process.env;
const [role, input, output] = process.argv.slice(2);
const gateway = trustedOrigin(env.CHECKOUT_BASE_URL ?? "http://localhost:3005");
const root = gateway + "/v1/checkout";
const schema = "veridex.stellar-checkout-quickstart/v1";
const orderIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

try {
  if (role === "buyer") {
    assert(!output, "Usage: npm run checkout:buyer -- <redacted-report.json>");
    await report(await buy(), input);
  } else {
    assert(role === "merchant" && input, "Usage: npm run checkout:merchant:verify -- <buyer-report.json> [redacted-report.json]");
    const buyer = JSON.parse(await readFile(input, "utf8")) as Awaited<ReturnType<typeof buy>>;
    await report(await verify(buyer), output);
  }
} catch (error) {
  // Assertion inspection can print a private quote response or entitlement.
  console.error("Checkout quickstart failed: " + (error instanceof Error ? error.message.split("\n")[0] : "unknown error"));
  process.exitCode = 1;
}

async function buy() {
  const bazaar = trustedOrigin(env.CHECKOUT_PROOF_BAZAAR_URL ?? "http://localhost:3001");
  const recipient = required("CHECKOUT_SELLER_ADDRESS");
  const cap = required("CHECKOUT_PROOF_MAX_USDC_ATOMIC");
  assert(/^[1-9][0-9]{0,15}$/.test(cap), "Set an explicit positive integer spending cap in USDC atomic units");
  const pilot = required("CHECKOUT_PILOT_TOKEN");
  const secret = required("BUYER_SECRET_KEY");
  const run = env.CHECKOUT_BUYER_RUN ?? "first";
  assert(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(run), "Use a lowercase slug for CHECKOUT_BUYER_RUN");
  const directory = ".veridex/checkout-" + run;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stateFile = directory + "/order.json";
  const signedFile = directory + "/authorization";
  let state = await readOptional(stateFile);
  if (!state) {
    const { offers } = await request<{ offers: Offer[] }>(bazaar + "/discovery/offers?q=data-pass&rail=stellar");
    const matches = offers.filter((offer) => offer.checkoutUrl === root + "/orders" &&
      offer.environment === "test" && offer.offerId === "data-pass");
    assert.equal(matches.length, 1, "Bazaar must return one test offer for the expected Gateway");
    const [offer] = matches;
    checkStellarTerms(offer.options.stellar, recipient, cap);
    assert(offer.referral, "Bazaar did not provide an attribution token");
    const next = JSON.stringify({ gateway, bazaar, offer, key: randomUUID() });
    await writeFile(stateFile, next, { flag: "wx", mode: 0o600 });
    state = next;
  }
  const { gateway: savedGateway, bazaar: savedBazaar, offer, key } = JSON.parse(state) as RunState;
  assert(savedGateway === gateway && savedBazaar === bazaar && offer.checkoutUrl === root + "/orders",
    "Saved checkout uses different origins");
  checkStellarTerms(offer.options.stellar, recipient, cap);
  const create = () => request<BuyerOrder>(root + "/orders", {
    method: "POST",
    headers: { ...auth(pilot), "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ offerId: offer.offerId, offerVersion: offer.offerVersion, referral: offer.referral, rail: "stellar" }),
  });
  const order = await create();
  const duplicate = await create();
  assert(orderIdPattern.test(order.orderId) && orderIdPattern.test(order.attempt.id), "Gateway returned invalid order identifiers");
  assert(order.orderId === duplicate.orderId && order.attempt.id === duplicate.attempt.id, "Order retry changed the order or attempt");
  assert(order.quote.offerId === offer.offerId && order.quote.offerVersion === offer.offerVersion &&
    order.quote.merchantId === offer.merchantId && order.attributionId, "Order does not match the discovered offer and attribution");
  assert(order.statusUrl === root + "/orders/" + order.orderId &&
    order.attempt.rail === "stellar" && order.attempt.paymentUrl === root + "/stellar/" + order.attempt.id,
  "Gateway returned an unexpected payment or status URL");
  assert.deepEqual(order.quote.options.stellar, offer.options.stellar, "The order terms differ from the Bazaar listing");
  checkStellarTerms(order.quote.options.stellar, recipient, cap);

  const savedSignature = await readOptional(signedFile);
  const signature = savedSignature ?? await submitStellar(order, secret,
    (signed) => writeFile(signedFile, signed, { flag: "wx", mode: 0o600 }));
  if (savedSignature) {
    // An interrupted run may have reached the network. Only the original authorization can be retried.
    await replayStellar(order, signature).catch(() => {});
  }
  const fulfilled = await waitForDelivery(order);
  const hash = fulfilled.payments[0].reference;
  const ledger = await verifyStellarTransaction(hash);
  const retries = await Promise.all([replayStellar(order, signature), replayStellar(order, signature)]);
  for (const retry of retries) {
    assert.equal(retry.status, 200, "Signed replay did not return the existing delivery");
    const returned = await retry.json() as OrderView;
    assertSinglePayment(returned, hash);
    assert(returned.fulfilledAt === fulfilled.fulfilledAt && returned.id === order.orderId,
      "Replay changed the delivery timestamp or order");
    assert.deepEqual(returned.entitlement, fulfilled.entitlement, "Replay changed the entitlement");
  }
  return {
    schema, environment: "stellar:testnet", offer: { id: offer.offerId, version: offer.offerVersion },
    orderId: order.orderId, amountAtomic: offer.options.stellar.amount, currency: "USDC",
    transactionHash: hash, ledger, fulfilledAt: fulfilled.fulfilledAt,
    checks: { discoveredInBazaar: true, orderRetryReusedAttempt: true, signedPaymentReplays: 2, sameEntitlement: true },
  };
}

async function verify(buyer: Awaited<ReturnType<typeof buy>>) {
  const { orderId, transactionHash } = buyer;
  assert(buyer.schema === schema && buyer.environment === "stellar:testnet" && orderIdPattern.test(orderId),
    "Expected a Stellar testnet buyer report");
  assert(buyer.checks?.discoveredInBazaar === true && buyer.checks.orderRetryReusedAttempt === true &&
    buyer.checks.sameEntitlement === true && buyer.checks.signedPaymentReplays === 2, "Buyer retry checks are missing");
  const headers = auth(required("CHECKOUT_MERCHANT_TOKEN"));
  const [{ order, timeline }, { orders }] = await Promise.all([
    request<{ order: OrderView; timeline: Array<{ type: string; reference?: string }> }>(
      root + "/merchant/orders/" + orderId, { headers }),
    request<{ orders: OrderView[] }>(root + "/merchant/orders?q=" + orderId, { headers }),
  ]);
  assert(order.id === orderId && order.attributionId && order.entitlement === null, "Merchant order or attribution is missing");
  assert(order.quote.offerId === buyer.offer?.id && order.quote.offerVersion === buyer.offer?.version &&
    order.quote.options.stellar.amount === buyer.amountAtomic && order.fulfilledAt === buyer.fulfilledAt,
  "Merchant order differs from the buyer report");
  assert(orders.length === 1 && orders[0].id === orderId, "Order missing from the merchant order list");
  assertSinglePayment(order, transactionHash);
  assertSinglePayment(orders[0], transactionHash);
  for (const type of ["payment_verified", "fulfillment_queued", "entitlement_granted"]) {
    assert.equal(timeline.filter((event) => event.type === type).length, 1, "Expected one merchant timeline event for " + type);
  }
  assert.equal(timeline.find((event) => event.type === "payment_verified")?.reference, transactionHash);
  assert.equal(await verifyStellarTransaction(transactionHash), buyer.ledger, "Buyer and merchant observed different ledgers");
  return {
    schema, environment: "stellar:testnet", offer: { id: order.quote.offerId, version: order.quote.offerVersion },
    orderId, amountAtomic: order.quote.options.stellar.amount, currency: "USDC",
    transactionHash, ledger: buyer.ledger, fulfilledAt: order.fulfilledAt,
    buyerChecks: {
      discoveredInBazaar: buyer.checks.discoveredInBazaar === true,
      orderRetryReusedAttempt: buyer.checks.orderRetryReusedAttempt === true,
      signedPaymentReplays: 2, sameEntitlement: true,
    },
    merchant: { acceptedPayments: 1, completedFulfillmentJobs: 1, entitlements: 1, timelineVerified: true },
    verifiedAt: new Date().toISOString(),
  };
}

async function waitForDelivery(order: BuyerOrder) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const view = await request<OrderView>(order.statusUrl, { headers: auth(order.buyerToken) });
    if (view.status === "fulfilled") {
      assertSinglePayment(view);
      assert(view.entitlement && view.fulfilledAt, "The fulfilled order has no entitlement");
      return view;
    }
    assert(!["expired", "reconciliation"].includes(view.status), "Order needs merchant review: " + order.orderId);
    await sleep(2_000);
  }
  throw new Error("Delivery is pending for " + order.orderId + ". Run the same command to resume the saved order.");
}

function assertSinglePayment(order: OrderView, hash = order.payments[0]?.reference) {
  assert(order.status === "fulfilled" && order.fulfillmentCount === 1 && order.payments.length === 1 &&
    order.payments[0].disposition === "accepted" && order.payments[0].rail === "stellar" &&
    order.payments[0].reference === hash, "Expected one confirmed payment and one fulfillment");
}

function trustedOrigin(value: string) {
  const url = new URL(value);
  assert(url.href === url.origin + "/" && !url.username && !url.password &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))),
  "Use an explicit HTTPS origin or loopback HTTP origin");
  return url.origin;
}

function auth(token: string) { return { Authorization: "Bearer " + token }; }
function required(key: string) {
  assert(env[key], key + " is required");
  return env[key];
}
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
  assert(response.ok, new URL(url).pathname + " returned HTTP " + response.status);
  return response.json() as Promise<T>;
}
async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}
async function report(data: unknown, path?: string) {
  const json = JSON.stringify(data, null, 2) + "\n";
  if (path) await writeFile(path, json, { flag: "wx", mode: 0o600 });
  process.stdout.write(json);
}
