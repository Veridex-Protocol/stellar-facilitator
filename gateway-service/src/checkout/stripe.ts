import { createHmac } from "node:crypto";
import { z } from "zod";
import { CheckoutError, validToken, type Attempt, type Order, type PaymentProof, type RefundProof, type Terms } from "./model.js";

type StripeTerms = Extract<Terms, { rail: "stripe" }>;

function termsFor(order: Order): StripeTerms {
  if (!order.quote.options.stripe) throw new CheckoutError("stripe_not_configured", 409);
  return order.quote.options.stripe;
}

const sessionId = z.string().regex(/^cs_test_[A-Za-z0-9]+$/);
const stripeSession = z.object({
  id: sessionId,
  livemode: z.literal(false),
  mode: z.literal("payment"),
  status: z.enum(["open", "complete", "expired"]),
  url: z.string().nullable(),
  amount_total: z.number().int(),
  currency: z.string(),
  payment_method_types: z.tuple([z.literal("card")]),
  expires_at: z.number().int(),
  client_reference_id: z.string(),
  metadata: z.object({ veridex_attempt: z.uuid() }),
  payment_status: z.string(),
  payment_intent: z.unknown().optional(),
});
const paidIntent = z.object({
  status: z.literal("succeeded"),
  currency: z.literal("usd"),
  amount_received: z.number().int(),
  latest_charge: z.object({
    id: z.string().regex(/^ch_[A-Za-z0-9]+$/).optional(),
    status: z.literal("succeeded"),
    paid: z.literal(true),
    captured: z.literal(true),
    amount_captured: z.number().int(),
    amount_refunded: z.number().int().nonnegative().optional(),
    currency: z.literal("usd"),
    created: z.number().int().positive(),
  }),
});
const refundPage = z.object({
  has_more: z.boolean(),
  data: z.array(z.object({
    id: z.string().regex(/^re_[A-Za-z0-9]+$/),
    charge: z.string(),
    amount: z.number().int().positive(),
    status: z.string().nullable(),
    currency: z.literal("usd"),
    created: z.number().int().positive(),
  })).max(100),
});

export function stripeEvent(raw: Uint8Array, signature: string | undefined, secret: string) {
  const fields = signature?.split(",").map((entry) => entry.trim()) ?? [];
  const timestamps = fields.filter((entry) => /^t=\d+$/.test(entry));
  if (timestamps.length !== 1 || Math.abs(Date.now() / 1000 - Number(timestamps[0].slice(2))) > 300) {
    throw new CheckoutError("invalid_stripe_signature", 401);
  }
  const expected = createHmac("sha256", secret).update(timestamps[0].slice(2) + ".").update(raw).digest("hex");
  if (!fields.some((entry) => entry.startsWith("v1=") && validToken(entry.slice(3), expected))) {
    throw new CheckoutError("invalid_stripe_signature", 401);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    throw new CheckoutError("invalid_stripe_event", 400);
  }
  const result = z.object({
    type: z.string(),
    livemode: z.literal(false),
    account: z.string().regex(/^acct_[A-Za-z0-9]+$/).optional(),
    data: z.object({ object: z.unknown() }),
  }).safeParse(decoded);
  if (!result.success) throw new CheckoutError("invalid_stripe_event", 400);
  if (!["checkout.session.completed", "checkout.session.expired", "checkout.session.async_payment_succeeded"].includes(result.data.type)) return;
  const object = z.object({ id: sessionId, metadata: z.object({ veridex_attempt: z.uuid() }) })
    .safeParse(result.data.data.object);
  if (object.success) return { account: result.data.account, sessionId: object.data.id, attemptId: object.data.metadata.veridex_attempt };
}

export class StripeCheckout {
  private directAccount?: Promise<string>;

  constructor(private readonly key: string | undefined, private readonly fetchImpl: typeof fetch = fetch) {}

  async start(order: Order, attempt: Attempt) {
    const terms = termsFor(order);
    const expiry = Math.floor(Date.parse(order.quote.expiresAt) / 1000);
    if (!attempt.startedAt || expiry - Date.now() / 1000 < 31 * 60) {
      throw new CheckoutError("stripe_session_window_closed", 409);
    }
    const body = new URLSearchParams({
      mode: "payment",
      "allowed_payment_method_types[0]": "card",
      client_reference_id: order.id,
      "metadata[veridex_attempt]": attempt.id,
      "line_items[0][price_data][currency]": terms.currency,
      "line_items[0][price_data][unit_amount]": terms.amount,
      "line_items[0][price_data][product_data][name]": order.quote.title,
      "line_items[0][quantity]": "1",
      expires_at: String(expiry),
      success_url: order.quote.baseUrl + "/v1/checkout/return/success",
      cancel_url: order.quote.baseUrl + "/v1/checkout/return/cancel",
    });
    const session = this.validate(await this.request("/checkout/sessions", await this.context(terms), body, attempt.id), order, attempt);
    const url = session.url && new URL(session.url);
    if (!url || url.origin !== "https://checkout.stripe.com" || url.username || url.password) {
      throw new CheckoutError("invalid_stripe_checkout_url", 502);
    }
    return { reference: session.id, url: url.href };
  }

  async inspect(order: Order, attempt: Attempt, reference: string, readRefunds = false):
  Promise<{ expired: boolean; proof?: PaymentProof; refunds?: RefundProof[] }> {
    if (!sessionId.safeParse(reference).success) throw new CheckoutError("invalid_stripe_session", 400);
    const session = this.validate(await this.request(
      "/checkout/sessions/" + reference + "?expand[]=payment_intent.latest_charge",
      await this.context(termsFor(order)),
    ), order, attempt);
    if (session.id !== reference) throw new CheckoutError("payment_reference_mismatch", 409);
    if (session.payment_status !== "paid" || session.status !== "complete") {
      return { expired: session.status === "expired" };
    }
    const paid = paidIntent.safeParse(session.payment_intent);
    if (!paid.success || paid.data.amount_received !== session.amount_total || paid.data.latest_charge.amount_captured !== session.amount_total) {
      throw new CheckoutError("stripe_charge_does_not_match_quote", 409);
    }
    const charge = paid.data.latest_charge;
    const refunds = readRefunds && (charge.amount_refunded ?? 0) > 0
      ? await this.succeededRefunds(termsFor(order), charge.id, charge.amount_captured)
      : undefined;
    return { expired: false, proof: { rail: "stripe", reference, settledAt: new Date(charge.created * 1000) }, refunds };
  }

  private async succeededRefunds(terms: StripeTerms, charge: string | undefined, captured: number): Promise<RefundProof[]> {
    if (!charge) throw new CheckoutError("stripe_refund_charge_missing", 502);
    const account = await this.context(terms);
    const params = new URLSearchParams({ charge, limit: "100" });
    const page = refundPage.safeParse(await this.request("/refunds?" + params, account));
    if (!page.success || page.data.has_more || page.data.data.some((refund) => refund.charge !== charge) ||
        new Set(page.data.data.map(({ id }) => id)).size !== page.data.data.length) {
      throw new CheckoutError("stripe_refunds_need_reconciliation", 502);
    }
    const succeeded = page.data.data.filter((refund) => refund.status === "succeeded");
    if (succeeded.reduce((sum, refund) => sum + refund.amount, 0) > captured) {
      throw new CheckoutError("stripe_refunds_exceed_payment", 409);
    }
    return succeeded.map((refund) => ({
      reference: refund.id, amount: refund.amount, createdAt: new Date(refund.created * 1000),
    }));
  }

  private validate(value: unknown, order: Order, attempt: Attempt) {
    const result = stripeSession.safeParse(value);
    const terms = termsFor(order);
    if (!result.success || result.data.client_reference_id !== order.id ||
        result.data.metadata.veridex_attempt !== attempt.id || result.data.currency !== terms.currency ||
        String(result.data.amount_total) !== terms.amount ||
        result.data.expires_at !== Math.floor(Date.parse(order.quote.expiresAt) / 1000)) {
      throw new CheckoutError("stripe_session_does_not_match_quote", 409);
    }
    return result.data;
  }

  private async context(terms: StripeTerms) {
    if (terms.accountMode !== "direct") return terms.account;
    this.directAccount ??= this.request("/account").then((value) =>
      z.object({ id: z.string() }).parse(value).id,
    ).catch((error) => {
      this.directAccount = undefined;
      throw error;
    });
    if (await this.directAccount !== terms.account) throw new CheckoutError("stripe_account_mismatch", 409);
  }

  private async request(path: string, account?: string, body?: URLSearchParams, idempotencyKey?: string) {
    const response = await this.fetchImpl("https://api.stripe.com/v1" + path, {
      method: body ? "POST" : "GET",
      headers: {
        ...(this.key ? { Authorization: "Bearer " + this.key } : {}),
        ...(account ? { "Stripe-Account": account } : {}),
        "Stripe-Version": "2026-11-18.endive",
        ...(idempotencyKey ? { "Idempotency-Key": "veridex-checkout-" + idempotencyKey } : {}),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new CheckoutError("stripe_unavailable", 502);
    return response.json() as Promise<unknown>;
  }
}
