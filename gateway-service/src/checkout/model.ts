import { timingSafeEqual } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { z } from "zod";

export const railSchema = z.enum(["stripe", "stellar"]);
export type Rail = z.infer<typeof railSchema>;
export type Terms =
  | { rail: "stripe"; amount: string; currency: "usd"; account: string; accountMode?: "connect" | "direct" }
  | { rail: "stellar"; amount: string; currency: "USDC"; network: "stellar:testnet"; asset: string; payTo: string };
export type AttemptState = "open" | "pending" | "unknown" | "closed" | "accepted" | "late";
export interface Quote {
  quoteId: string;
  offerId: string;
  offerVersion: string;
  title: string;
  merchantId: string;
  options: { stellar: Extract<Terms, { rail: "stellar" }>; stripe?: Extract<Terms, { rail: "stripe" }> };
  fulfillment: { kind: "data_pass"; sku: string };
  baseUrl: string;
  issuedAt: string;
  expiresAt: string;
}
export interface Order {
  id: string;
  attributionId: string | null;
  quote: Quote;
  acceptedAttemptId: string | null;
}
export interface Attempt {
  id: string;
  orderId: string;
  rail: Rail;
  state: AttemptState;
  reference: string | null;
  authorizationId: string | null;
  payer: string | null;
  checkoutUrl: string | null;
  startedAt: Date | null;
  scanLedger: number | null;
  scanCursor: string | null;
  recoveryReason: string | null;
}
export interface PaymentProof {
  rail: Rail;
  reference: string;
  settledAt: Date;
}
export interface RefundProof {
  reference: string;
  amount: number;
  createdAt: Date;
}
export class CheckoutError extends Error {
  constructor(readonly code: string, readonly status: 400 | 401 | 404 | 409 | 502 | 503) { super(code); }
}

const secret = z.string().min(32).max(512);
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const envSchema = z.object({
  CHECKOUT_BASE_URL: z.url(),
  CHECKOUT_PILOT_TOKEN: secret,
  CHECKOUT_MERCHANT_TOKEN: secret,
  CHECKOUT_TOKEN_SECRET: secret,
  CHECKOUT_MERCHANT_ID: id,
  CHECKOUT_SELLER_ADDRESS: z.string().refine((x) => StrKey.isValidEd25519PublicKey(x) || StrKey.isValidContract(x)),
  CHECKOUT_STRIPE_MODE: z.enum(["connect", "direct", "disabled"]).default("connect"),
  CHECKOUT_STRIPE_TRANSPORT: z.enum(["api", "cli"]).default("api"),
  CHECKOUT_STRIPE_ACCOUNT: z.string().default(""),
  CHECKOUT_STRIPE_SECRET_KEY: z.string().default(""),
  CHECKOUT_STRIPE_WEBHOOK_SECRET: z.string().default(""),
  CHECKOUT_USD_CENTS: z.coerce.number().int().min(50).max(99999999).default(500),
  CHECKOUT_USDC_ATOMIC: z.string().regex(/^[1-9][0-9]{0,15}$/).default("50000000"),
  CHECKOUT_STELLAR_RPC_URL: z.url().default("https://soroban-testnet.stellar.org"),
  CHECKOUT_DATA_JSON: z.preprocess((value) => value === "" ? undefined : value,
    z.string().max(128_000).default('{"dataset":"Veridex testnet data pass","rows":[{"city":"Lagos","sample":true}]}')),
  CHECKOUT_OFFER_VERSION: id.default("v1"),
});
export function checkoutConfig(env: NodeJS.ProcessEnv) {
  const e = envSchema.parse(env);
  if (new Set([e.CHECKOUT_PILOT_TOKEN, e.CHECKOUT_MERCHANT_TOKEN, e.CHECKOUT_TOKEN_SECRET]).size !== 3) {
    throw new Error("Choose separate checkout tokens and signing secret");
  }
  const url = new URL(e.CHECKOUT_BASE_URL);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))) {
    throw new Error("CHECKOUT_BASE_URL must be an HTTPS origin or local HTTP origin");
  }
  const data: unknown = JSON.parse(e.CHECKOUT_DATA_JSON);
  if (!data || typeof data !== "object") throw new Error("CHECKOUT_DATA_JSON must contain a JSON object or array");
  const stripeMode = e.CHECKOUT_STRIPE_MODE;
  const stripeTransport = e.CHECKOUT_STRIPE_TRANSPORT;
  if (stripeTransport === "cli" && (stripeMode !== "direct" || !["127.0.0.1", "localhost"].includes(url.hostname))) {
    throw new Error("Stripe CLI transport requires direct mode and a loopback checkout origin");
  }
  const testKey = z.string().regex(/^(sk|rk)_test_[A-Za-z0-9]+$/);
  const stripe = stripeMode === "disabled" ? undefined : z.object({
    account: z.string().regex(/^acct_[A-Za-z0-9]+$/),
    key: stripeTransport === "cli" ? z.undefined() : testKey,
    webhookSecret: z.string().regex(/^whsec_[A-Za-z0-9]+$/),
  }).parse({
    account: e.CHECKOUT_STRIPE_ACCOUNT,
    key: stripeTransport === "cli" ? undefined : e.CHECKOUT_STRIPE_SECRET_KEY,
    webhookSecret: e.CHECKOUT_STRIPE_WEBHOOK_SECRET,
  });
  return {
    baseUrl: url.origin,
    pilotToken: e.CHECKOUT_PILOT_TOKEN,
    merchantToken: e.CHECKOUT_MERCHANT_TOKEN,
    tokenSecret: e.CHECKOUT_TOKEN_SECRET,
    stripe: stripe && { ...stripe, transport: stripeTransport },
    rpcUrl: e.CHECKOUT_STELLAR_RPC_URL,
    data,
    offer: {
      offerId: "data-pass",
      offerVersion: e.CHECKOUT_OFFER_VERSION,
      merchantId: e.CHECKOUT_MERCHANT_ID,
      title: "Veridex Data Pass",
      fulfillment: { kind: "data_pass", sku: "data-pass" },
      options: {
        ...(stripe && stripeMode !== "disabled" ? { stripe: {
          rail: "stripe", amount: String(e.CHECKOUT_USD_CENTS), currency: "usd", account: stripe.account, accountMode: stripeMode,
        } } : {}),
        stellar: { rail: "stellar", amount: e.CHECKOUT_USDC_ATOMIC, currency: "USDC", network: "stellar:testnet", asset: USDC_TESTNET_ADDRESS, payTo: e.CHECKOUT_SELLER_ADDRESS },
      },
    } satisfies Omit<Quote, "quoteId" | "baseUrl" | "issuedAt" | "expiresAt">,
  };
}
export type CheckoutConfig = ReturnType<typeof checkoutConfig>;

export function validToken(value: string | undefined, expected: string) {
  if (!value || value.length !== expected.length) return false;
  const actual = Buffer.from(value);
  const target = Buffer.from(expected);
  return actual.length === target.length && timingSafeEqual(actual, target);
}
