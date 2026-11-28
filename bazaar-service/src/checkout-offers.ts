import { z } from "zod";

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const atomic = z.string().regex(/^[1-9][0-9]{0,15}$/);
const stellarAddress = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const offerSchema = z.object({
  offerId: slug,
  offerVersion: slug,
  merchantId: slug,
  title: z.string().min(1).max(120),
  environment: z.literal("test"),
  options: z.object({
    stellar: z.object({
      rail: z.literal("stellar"), amount: atomic, currency: z.literal("USDC"), network: z.literal("stellar:testnet"),
      asset: stellarAddress, payTo: stellarAddress,
    }),
    stripe: z.object({
      rail: z.literal("stripe"), amount: atomic, currency: z.literal("usd"),
      account: z.string().regex(/^acct_[A-Za-z0-9]+$/), accountMode: z.enum(["connect", "direct"]).optional(),
    }).optional(),
  }),
  fulfillment: z.object({ kind: z.literal("data_pass"), sku: slug }),
  checkoutUrl: z.string().url(),
  referral: z.string().regex(/^\d{13}\.[A-Za-z0-9_-]{43}$/),
});
const projectionSchema = z.object({ offers: z.array(offerSchema).max(1) });
const sourceSchema = z.object({ operatorId: slug, source: z.string().url(), checkoutOrigin: z.string().url() }).strict();

interface Operator {
  operatorId: string;
  source: string;
  checkoutOrigin?: string;
}

function parseOrigin(value: string, publicOrigin = false) {
  const url = new URL(value);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && (!publicOrigin || local)))) {
    throw new Error("Checkout offer sources require explicit origins");
  }
  return url.origin;
}

export function checkoutOperators(env: NodeJS.ProcessEnv): Operator[] {
  if (!env.CHECKOUT_OFFER_SOURCES) {
    return env.CHECKOUT_OFFER_SOURCE ? [{ operatorId: "local", source: parseOrigin(env.CHECKOUT_OFFER_SOURCE) }] : [];
  }
  const operators = z.array(sourceSchema).min(1).max(8).parse(JSON.parse(env.CHECKOUT_OFFER_SOURCES)).map((entry) => ({
    operatorId: entry.operatorId,
    source: parseOrigin(entry.source),
    checkoutOrigin: parseOrigin(entry.checkoutOrigin, true),
  }));
  for (const key of ["operatorId", "source", "checkoutOrigin"] as const) {
    if (new Set(operators.map((entry) => entry[key])).size !== operators.length) {
      throw new Error("Each checkout offer source must have distinct operator and origin values");
    }
  }
  return operators;
}

export async function discoverCheckoutOffers(operators: Operator[], query?: string, rail?: string) {
  const results = await Promise.all(operators.map(async (operator) => {
    const url = new URL("/v1/checkout/offers", operator.source);
    if (query) url.searchParams.set("q", query);
    if (rail) url.searchParams.set("rail", rail);
    try {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3_000) });
      if (!response.ok || !response.body) return null;
      const raw = await new Response(boundedStream(response.body)).json();
      const { offers } = projectionSchema.parse(raw);
      return offers.map((offer) => {
        const checkout = new URL(offer.checkoutUrl);
        if (checkout.pathname !== "/v1/checkout/orders" || checkout.hash || checkout.search || checkout.username ||
            checkout.password || parseOrigin(checkout.origin, true) !== (operator.checkoutOrigin ?? checkout.origin)) {
          throw new Error("Checkout URL does not match the operator");
        }
        return {
          ...offer,
          operatorId: operator.operatorId,
          paymentOptions: [
            ...(offer.options.stripe ? [{ rail: "stripe", action: "buyer_handoff_required" }] : []),
            { rail: "stellar", action: "agent_can_pay" },
          ],
        };
      });
    } catch {
      return null;
    }
  }));
  const unavailableOperators = operators.filter((_operator, index) => results[index] === null).map(({ operatorId }) => operatorId);
  return {
    offers: results.flatMap((offer) => offer ?? []),
    unavailableOperators,
    allUnavailable: unavailableOperators.length === operators.length,
  };
}

function boundedStream(stream: ReadableStream<Uint8Array>) {
  let total = 0;
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > 64_000) controller.error(new Error("Checkout offer exceeds size limit"));
      else controller.enqueue(chunk);
    },
  }));
}
