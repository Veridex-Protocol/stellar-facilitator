import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { CheckoutError, type Attempt, type Order, type PaymentProof, type Quote, type Rail, type RefundProof } from "./model.js";

const schema = `
CREATE TABLE IF NOT EXISTS checkout_orders (
  id uuid PRIMARY KEY,
  merchant_id text NOT NULL,
  request_key uuid NOT NULL,
  request_rail text NOT NULL,
  request_referral text,
  attribution_id uuid UNIQUE,
  quote jsonb NOT NULL,
  product_data jsonb NOT NULL,
  active_attempt_id uuid NOT NULL,
  accepted_attempt_id uuid,
  UNIQUE (merchant_id, request_key)
);
CREATE TABLE IF NOT EXISTS checkout_attempts (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES checkout_orders(id),
  rail text NOT NULL CHECK (rail IN ('stellar', 'stripe')),
  state text NOT NULL CHECK (state IN ('open', 'pending', 'unknown', 'closed', 'accepted', 'late')),
  reference text,
  authorization_id text UNIQUE,
  payer text,
  checkout_url text,
  started_at timestamptz,
  check_after timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rail, reference)
);
CREATE TABLE IF NOT EXISTS checkout_payments (
  rail text NOT NULL,
  reference text NOT NULL,
  attempt_id uuid NOT NULL REFERENCES checkout_attempts(id),
  settled_at timestamptz NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('accepted', 'reconciliation')),
  PRIMARY KEY (rail, reference)
);
CREATE UNIQUE INDEX IF NOT EXISTS checkout_accepted_payment_once
  ON checkout_payments (attempt_id) WHERE disposition = 'accepted';
CREATE TABLE IF NOT EXISTS checkout_stripe_refunds (
  reference text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES checkout_orders(id),
  amount bigint NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS checkout_stripe_refunds_order ON checkout_stripe_refunds(order_id,created_at);
CREATE TABLE IF NOT EXISTS checkout_fulfillment_jobs (
  order_id uuid PRIMARY KEY REFERENCES checkout_orders(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  fulfilled_at timestamptz
);
CREATE TABLE IF NOT EXISTS checkout_entitlements (
  order_id uuid PRIMARY KEY REFERENCES checkout_orders(id),
  fulfillment jsonb NOT NULL,
  data jsonb NOT NULL
);
`;

interface LockedOrder extends Order {
  activeAttemptId: string;
  requestRail: Rail;
  requestReferral: string | null;
}

const orderColumns = 'id, quote, attribution_id AS "attributionId", request_rail AS "requestRail", request_referral AS "requestReferral", active_attempt_id AS "activeAttemptId", accepted_attempt_id AS "acceptedAttemptId"';
const attemptColumns = 'id, order_id AS "orderId", rail, state, reference, authorization_id AS "authorizationId", payer, checkout_url AS "checkoutUrl", started_at AS "startedAt"';

export class CheckoutStore {
  constructor(private readonly pool: Pool) {}

  async initialize() {
    await this.transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('veridex-checkout-schema-v1'))");
      await db.query(schema);
    });
  }

  private async transaction<T>(run: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const result = await run(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") throw new CheckoutError("payment_identity_already_bound", 409);
      throw error;
    } finally {
      db.release();
    }
  }

  async findOrderByKey(merchantId: string, requestKey: string): Promise<LockedOrder | undefined> {
    const { rows } = await this.pool.query<LockedOrder>(`
      SELECT ${orderColumns} FROM checkout_orders WHERE merchant_id=$1 AND request_key=$2
    `, [merchantId, requestKey]);
    return rows[0];
  }

  assertSameRequest(order: LockedOrder, request: { offerId: string; offerVersion: string; rail: Rail; referral?: string }) {
    if (order.quote.offerId !== request.offerId || order.quote.offerVersion !== request.offerVersion ||
        order.requestRail !== request.rail || order.requestReferral !== (request.referral ?? null)) {
      throw new CheckoutError("idempotency_key_conflict", 409);
    }
  }

  async create(requestKey: string, rail: Rail, quote: Quote, productData: unknown, referral?: string) {
    return this.transaction(async (db) => {
      const id = randomUUID();
      const attemptId = randomUUID();
      const inserted = await db.query<LockedOrder>(`
        INSERT INTO checkout_orders (id, merchant_id, request_key, request_rail, request_referral, attribution_id, quote, product_data, active_attempt_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (merchant_id, request_key) DO NOTHING RETURNING ${orderColumns}
      `, [id, quote.merchantId, requestKey, rail, referral ?? null, referral ? randomUUID() : null, quote, JSON.stringify(productData), attemptId]);
      if (inserted.rows[0]) {
        return { order: inserted.rows[0], attempt: await this.insertAttempt(db, id, attemptId, rail) };
      }
      const current = await db.query<LockedOrder>(`
        SELECT ${orderColumns} FROM checkout_orders WHERE merchant_id=$1 AND request_key=$2 FOR UPDATE
      `, [quote.merchantId, requestKey]);
      const order = current.rows[0];
      this.assertSameRequest(order, { ...quote, rail, referral });
      return { order, attempt: await this.getAttempt(order.activeAttemptId, db) };
    });
  }

  private async insertAttempt(db: PoolClient, orderId: string, attemptId: string, rail: Rail) {
    const { rows } = await db.query<Attempt>(`
      INSERT INTO checkout_attempts (id,order_id,rail,state) VALUES ($1,$2,$3,'open') RETURNING ${attemptColumns}
    `, [attemptId, orderId, rail]);
    return rows[0];
  }

  async order(id: string, db: Pool | PoolClient = this.pool, lock = false) {
    const { rows } = await db.query<LockedOrder>(`
      SELECT ${orderColumns} FROM checkout_orders WHERE id=$1 ${lock ? "FOR UPDATE" : ""}
    `, [id]);
    if (!rows[0]) throw new CheckoutError("order_not_found", 404);
    return rows[0];
  }

  async findAttempt(id: string, db: Pool | PoolClient = this.pool): Promise<Attempt | undefined> {
    const { rows } = await db.query<Attempt>(`SELECT ${attemptColumns} FROM checkout_attempts WHERE id=$1`, [id]);
    return rows[0];
  }

  async getAttempt(id: string, db: Pool | PoolClient = this.pool) {
    const attempt = await this.findAttempt(id, db);
    if (!attempt) throw new CheckoutError("attempt_not_found", 404);
    return attempt;
  }

  async switchRail(orderId: string, rail: Rail) {
    return this.transaction(async (db) => {
      const order = await this.order(orderId, db, true);
      const attempt = await this.getAttempt(order.activeAttemptId, db);
      if (attempt.rail === rail) return attempt;
      this.assertOpen(order, attempt);
      await db.query("UPDATE checkout_attempts SET state='closed' WHERE id=$1", [attempt.id]);
      const next = await this.insertAttempt(db, order.id, randomUUID(), rail);
      await db.query("UPDATE checkout_orders SET active_attempt_id=$1 WHERE id=$2", [next.id, order.id]);
      return next;
    });
  }

  private assertOpen(order: LockedOrder, attempt: Attempt) {
    if (order.activeAttemptId !== attempt.id || order.acceptedAttemptId || attempt.state !== "open") {
      throw new CheckoutError("attempt_already_started_or_closed", 409);
    }
    if (Date.parse(order.quote.expiresAt) <= Date.now()) throw new CheckoutError("quote_expired", 409);
  }

  async claim(orderId: string, attemptId: string, stellar?: { authorizationId: string; payer: string }) {
    return this.transaction(async (db) => {
      const order = await this.order(orderId, db, true);
      const attempt = await this.getAttempt(attemptId, db);
      this.assertOpen(order, attempt);
      if (attempt.rail !== (stellar ? "stellar" : "stripe")) throw new CheckoutError("wrong_rail", 409);
      const { rows } = await db.query<Attempt>(`
        UPDATE checkout_attempts SET state='pending', started_at=now(), authorization_id=$2, payer=$3
        WHERE id=$1 RETURNING ${attemptColumns}
      `, [attemptId, stellar?.authorizationId ?? null, stellar?.payer ?? null]);
      return rows[0];
    });
  }

  async bindReference(attempt: Attempt, reference: string, checkoutUrl?: string) {
    const { rowCount } = await this.pool.query(`
      UPDATE checkout_attempts SET reference=$2, checkout_url=COALESCE($3, checkout_url)
      WHERE id=$1 AND started_at IS NOT NULL AND (reference IS NULL OR reference=$2)
    `, [attempt.id, reference, checkoutUrl ?? null]).catch((error) => {
      if (error.code === "23505") throw new CheckoutError("payment_identity_already_bound", 409);
      throw error;
    });
    if (!rowCount) throw new CheckoutError("payment_reference_mismatch", 409);
  }

  async markUnknown(attemptId: string) {
    await this.pool.query("UPDATE checkout_attempts SET state='unknown' WHERE id=$1 AND state='pending'", [attemptId]);
  }

  async markInterruptedStellarAttempts() {
    await this.pool.query(`
      UPDATE checkout_attempts SET state='unknown'
      WHERE rail='stellar' AND state='pending' AND reference IS NULL AND started_at < now()-interval '2 minutes'
    `);
  }

  async closeExpiredStripeAttempt(attemptId: string) {
    await this.pool.query(`
      UPDATE checkout_attempts SET state='closed'
      WHERE id=$1 AND rail='stripe' AND state IN ('pending','unknown')
    `, [attemptId]);
  }

  async recordPayment(attempt: Attempt, proof: PaymentProof) {
    return this.transaction(async (db) => {
      const order = await this.order(attempt.orderId, db, true);
      const current = await this.getAttempt(attempt.id, db);
      if (current.rail !== proof.rail || !current.startedAt || current.reference !== proof.reference) {
        throw new CheckoutError("payment_reference_mismatch", 409);
      }
      const eligible = order.activeAttemptId === current.id && !order.acceptedAttemptId &&
        current.state !== "closed" &&
        proof.settledAt.getTime() >= Math.floor(current.startedAt.getTime() / 1000) * 1000 &&
        proof.settledAt.getTime() <= Date.parse(order.quote.expiresAt);
      const disposition = eligible ? "accepted" : "reconciliation";
      const insert = await db.query(`
        INSERT INTO checkout_payments (rail,reference,attempt_id,settled_at,disposition)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING
      `, [proof.rail, proof.reference, current.id, proof.settledAt, disposition]);
      if (!insert.rowCount) return;
      await db.query("UPDATE checkout_attempts SET state=$2 WHERE id=$1", [current.id, eligible ? "accepted" : "late"]);
      if (eligible) {
        await db.query("UPDATE checkout_orders SET accepted_attempt_id=$1 WHERE id=$2", [current.id, order.id]);
        await db.query("INSERT INTO checkout_fulfillment_jobs (order_id) VALUES ($1)", [order.id]);
      }
    });
  }

  async recordStripeRefunds(attempt: Attempt, refunds: RefundProof[]) {
    if (!refunds.length) return;
    await this.transaction(async (db) => {
      const order = await this.order(attempt.orderId, db, true);
      if (attempt.rail !== "stripe" || order.acceptedAttemptId !== attempt.id || !order.quote.options.stripe) {
        throw new CheckoutError("stripe_payment_not_accepted", 409);
      }
      for (const refund of refunds) {
        await db.query(`
          INSERT INTO checkout_stripe_refunds (reference,order_id,amount,created_at) VALUES ($1,$2,$3,$4)
          ON CONFLICT (reference) DO NOTHING
        `, [refund.reference, order.id, refund.amount, refund.createdAt]);
      }
      const { rows } = await db.query<{ total: string }>(`
        SELECT COALESCE(sum(amount),0)::text AS total FROM checkout_stripe_refunds WHERE order_id=$1
      `, [order.id]);
      if (BigInt(rows[0].total) > BigInt(order.quote.options.stripe.amount)) {
        throw new CheckoutError("stripe_refunds_exceed_payment", 409);
      }
    });
  }

  async dueAttempts() {
    const { rows } = await this.pool.query<Attempt>(`
      WITH due AS (
        SELECT id FROM checkout_attempts
        WHERE state IN ('pending','unknown') AND reference IS NOT NULL AND check_after <= now()
        ORDER BY check_after LIMIT 10 FOR UPDATE SKIP LOCKED
      )
      UPDATE checkout_attempts SET check_after=now()+interval '1 minute'
      WHERE id IN (SELECT id FROM due) RETURNING ${attemptColumns}
    `);
    return rows;
  }

  async fulfill() {
    return this.transaction(async (db) => {
      const jobs = await db.query<{ order_id: string }>(`
        SELECT order_id FROM checkout_fulfillment_jobs WHERE fulfilled_at IS NULL
        ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED
      `);
      if (!jobs.rows.length) return 0;
      const ids = jobs.rows.map(({ order_id }) => order_id);
      await db.query(`
        INSERT INTO checkout_entitlements (order_id, fulfillment, data)
        SELECT id, quote->'fulfillment', product_data FROM checkout_orders WHERE id=ANY($1::uuid[])
        ON CONFLICT (order_id) DO NOTHING
      `, [ids]);
      await db.query("UPDATE checkout_fulfillment_jobs SET fulfilled_at=now() WHERE order_id=ANY($1::uuid[])", [ids]);
      return ids.length;
    });
  }

  async view(orderId: string, merchant = false) {
    const { rows } = await this.pool.query(`
      SELECT o.id, o.quote,
        o.attribution_id AS "attributionId",
        CASE WHEN j.fulfilled_at IS NOT NULL THEN 'fulfilled' WHEN j.order_id IS NOT NULL THEN 'paid'
          WHEN a.state='late' THEN 'reconciliation' WHEN a.state IN ('pending','unknown') THEN a.state
          WHEN (o.quote->>'expiresAt')::timestamptz <= now() THEN 'expired' ELSE 'awaiting_payment' END AS status,
        jsonb_build_object('id',a.id,'rail',a.rail,'state',a.state,'reference',a.reference,'checkoutUrl',${merchant ? "NULL::text" : "a.checkout_url"}) AS attempt,
        j.fulfilled_at AS "fulfilledAt",
        CASE WHEN e.order_id IS NOT NULL THEN 1 ELSE 0 END AS "fulfillmentCount",
        ${merchant ? "NULL" : "e.data"} AS entitlement,
        COALESCE((SELECT sum(r.amount) FROM checkout_stripe_refunds r WHERE r.order_id=o.id),0)::text AS "refundedAmountCents",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('rail',p.rail,'reference',p.reference,'settledAt',p.settled_at,'disposition',p.disposition) ORDER BY p.settled_at)
          FROM checkout_payments p JOIN checkout_attempts pa ON pa.id=p.attempt_id WHERE pa.order_id=o.id), '[]') AS payments
      FROM checkout_orders o JOIN checkout_attempts a ON a.id=o.active_attempt_id
      LEFT JOIN checkout_fulfillment_jobs j ON j.order_id=o.id LEFT JOIN checkout_entitlements e ON e.order_id=o.id
      WHERE o.id=$1
    `, [orderId]);
    if (!rows[0]) throw new CheckoutError("order_not_found", 404);
    return rows[0];
  }

  async recentOrders(merchantId: string) {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM checkout_orders WHERE merchant_id=$1 ORDER BY (quote->>'issuedAt') DESC, id LIMIT 30
    `, [merchantId]);
    return Promise.all(rows.map(({ id }) => this.view(id, true)));
  }
}
