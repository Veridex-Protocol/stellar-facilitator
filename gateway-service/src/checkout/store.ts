import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { type InvoiceDocument, type InvoiceInput } from "./invoice.js";
import { existingInvoice, invoiceSchema, writeInvoice, writeStripeCreditNotes } from "./invoice-store.js";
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
ALTER TABLE checkout_attempts
  ADD COLUMN IF NOT EXISTS scan_ledger integer,
  ADD COLUMN IF NOT EXISTS scan_cursor text,
  ADD COLUMN IF NOT EXISTS recovery_reason text,
  ADD COLUMN IF NOT EXISTS recovery_error text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz;
ALTER TABLE checkout_attempts ALTER COLUMN created_at SET DEFAULT now();
CREATE INDEX IF NOT EXISTS checkout_attempts_reconciliation_due
  ON checkout_attempts(check_after,id) WHERE state IN ('pending','unknown');
CREATE TABLE IF NOT EXISTS checkout_reconciliation_actions (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES checkout_attempts(id),
  action text NOT NULL CHECK (action IN ('refresh_stripe','link_stellar_transaction')),
  occurred_at timestamptz NOT NULL DEFAULT now()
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
const attemptColumns = 'id, order_id AS "orderId", rail, state, reference, authorization_id AS "authorizationId", payer, checkout_url AS "checkoutUrl", started_at AS "startedAt", scan_ledger AS "scanLedger", scan_cursor AS "scanCursor", recovery_reason AS "recoveryReason"';

export class CheckoutStore {
  constructor(private readonly pool: Pool) {}

  async initialize() {
    await this.transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('veridex-checkout-schema-v1'))");
      await db.query(schema);
      await db.query(invoiceSchema);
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
      await db.query("UPDATE checkout_attempts SET state='closed', closed_at=now() WHERE id=$1", [attempt.id]);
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

  async claim(orderId: string, attemptId: string, stellar?: { authorizationId: string; payer: string; scanLedger?: number }) {
    return this.transaction(async (db) => {
      const order = await this.order(orderId, db, true);
      const attempt = await this.getAttempt(attemptId, db);
      this.assertOpen(order, attempt);
      if (attempt.rail !== (stellar ? "stellar" : "stripe")) throw new CheckoutError("wrong_rail", 409);
      const { rows } = await db.query<Attempt>(`
        UPDATE checkout_attempts SET state='pending', started_at=now(), authorization_id=$2, payer=$3, scan_ledger=$4
        WHERE id=$1 RETURNING ${attemptColumns}
      `, [attemptId, stellar?.authorizationId ?? null, stellar?.payer ?? null, stellar?.scanLedger ?? null]);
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
      UPDATE checkout_attempts SET state='closed', closed_at=now()
      WHERE id=$1 AND rail='stripe' AND state IN ('pending','unknown')
    `, [attemptId]);
  }

  async recordPayment(attempt: Attempt, proof: PaymentProof, discoverReference = false) {
    return this.transaction(async (db) => {
      const order = await this.order(attempt.orderId, db, true);
      const current = await this.getAttempt(attempt.id, db);
      if (current.rail !== proof.rail || !current.startedAt || (current.reference !== proof.reference &&
          !(discoverReference && current.rail === "stellar" && current.reference === null))) {
        throw new CheckoutError("payment_reference_mismatch", 409);
      }
      if (current.reference === null) {
        await db.query("UPDATE checkout_attempts SET reference=$2 WHERE id=$1", [current.id, proof.reference]);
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
      await db.query("UPDATE checkout_attempts SET state=$2, recovery_reason=NULL, recovery_error=NULL WHERE id=$1", [current.id, eligible ? "accepted" : "late"]);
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
      await writeStripeCreditNotes(db, order.id, await existingInvoice(db, order.id));
    });
  }

  async issueInvoice(merchantId: string, orderId: string, terms: InvoiceInput) {
    return this.transaction(async (db) => {
      const order = await this.order(orderId, db, true);
      if (order.quote.merchantId !== merchantId) throw new CheckoutError("order_not_found", 404);
      return writeInvoice(db, order, terms);
    });
  }

  async invoiceDocuments(orderId: string, documentId?: string) {
    const { rows } = await this.pool.query<{ snapshot: InvoiceDocument }>(`
      SELECT snapshot FROM checkout_invoice_documents
      WHERE order_id=$1 AND ($2::uuid IS NULL OR id=$2)
      ORDER BY refund_reference IS NOT NULL,snapshot->>'issuedAt',id
    `, [orderId, documentId ?? null]);
    return rows.map(({ snapshot }) => snapshot);
  }

  async dueAttempts(merchantId: string) {
    const { rows } = await this.pool.query<Attempt>(`
      WITH due AS (
        SELECT id FROM checkout_attempts
        WHERE check_after <= now()
          AND EXISTS (SELECT 1 FROM checkout_orders o WHERE o.id=order_id AND o.merchant_id=$1)
          AND (
          (state IN ('pending','unknown') AND reference IS NOT NULL) OR
          (state='unknown' AND rail='stellar' AND reference IS NULL AND scan_ledger IS NOT NULL
            AND recovery_reason IS NULL)
        )
        ORDER BY check_after LIMIT 10 FOR UPDATE SKIP LOCKED
      )
      UPDATE checkout_attempts SET check_after=now()+interval '2 minutes'
      WHERE id IN (SELECT id FROM due) RETURNING ${attemptColumns}
    `, [merchantId]);
    return rows;
  }

  async advanceStellarScan(attempt: Attempt, progress: { ledger: number; cursor: string | null; reason?: string }) {
    await this.pool.query(`
      UPDATE checkout_attempts SET scan_ledger=$2, scan_cursor=$3, recovery_reason=$4, recovery_error=NULL,
        check_after=now()+interval '10 seconds'
      WHERE id=$1 AND state='unknown' AND reference IS NULL AND recovery_reason IS NULL
        AND scan_ledger=$5 AND scan_cursor IS NOT DISTINCT FROM $6::text
    `, [attempt.id, progress.ledger, progress.cursor, progress.reason ?? null, attempt.scanLedger, attempt.scanCursor]);
  }

  async noteStellarScanError(attemptId: string) {
    await this.pool.query(`
      UPDATE checkout_attempts SET recovery_error='stellar_rpc_recheck_pending'
      WHERE id=$1 AND state='unknown' AND reference IS NULL AND recovery_reason IS NULL
    `, [attemptId]);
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

  async merchantOrders(merchantId: string, filters: { q?: string; before?: string; limit: number; queue?: boolean }) {
    const { rows } = await this.pool.query<{ id: string; reason: string | null }>(`
      SELECT o.id, CASE
        WHEN a.state='late' THEN 'settlement_needs_review'
        WHEN a.state IN ('pending','unknown') AND a.reference IS NOT NULL THEN 'provider_confirmation_pending'
        WHEN a.rail='stellar' AND a.state IN ('pending','unknown') THEN
          COALESCE(a.recovery_reason, a.recovery_error, CASE WHEN a.scan_ledger IS NULL THEN 'transaction_hash_required'
            WHEN a.state='pending' THEN 'submission_in_progress' ELSE 'searching_stellar' END)
        WHEN a.rail='stripe' AND a.state IN ('pending','unknown') THEN 'stripe_session_reference_pending'
      END AS reason
      FROM checkout_orders o JOIN checkout_attempts a ON a.id=o.active_attempt_id
      WHERE o.merchant_id=$1 AND (NOT $4::boolean OR a.state IN ('pending','unknown','late'))
        AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM checkout_attempts x
          WHERE x.order_id=o.id AND x.reference=$2)
          OR o.id::text=$2 OR o.attribution_id::text=$2)
        AND ($3::uuid IS NULL OR (o.quote->>'issuedAt',o.id) <
          (SELECT b.quote->>'issuedAt', b.id FROM checkout_orders b WHERE b.id=$3 AND b.merchant_id=$1))
      ORDER BY o.quote->>'issuedAt' DESC, o.id DESC LIMIT $5
    `, [merchantId, filters.q ?? null, filters.before ?? null, filters.queue ?? false, filters.limit + 1]);
    const page = rows.slice(0, filters.limit);
    return {
      orders: await Promise.all(page.map(async ({ id, reason }) => ({ ...await this.view(id, true), reconciliationReason: reason }))),
      nextCursor: rows.length > filters.limit ? page.at(-1)!.id : null,
    };
  }

  async merchantTimeline(merchantId: string, orderId: string) {
    const { rows } = await this.pool.query(`
      WITH selected AS (SELECT id, quote FROM checkout_orders WHERE id=$1 AND merchant_id=$2),
      events AS (
        SELECT (quote->>'issuedAt')::timestamptz AS occurred_at, 0 AS sort_key, id::text AS event_id,
          jsonb_build_object('type','quote_issued','quoteId',quote->>'quoteId') AS data FROM selected
        UNION ALL SELECT a.created_at, 1, a.id::text,
          jsonb_build_object('type','attempt_created','attemptId',a.id,'rail',a.rail)
          FROM checkout_attempts a JOIN selected o ON o.id=a.order_id WHERE a.created_at IS NOT NULL
        UNION ALL SELECT a.closed_at, 2, a.id::text,
          jsonb_build_object('type','attempt_closed','attemptId',a.id,'rail',a.rail)
          FROM checkout_attempts a JOIN selected o ON o.id=a.order_id WHERE a.closed_at IS NOT NULL
        UNION ALL SELECT a.started_at, 3, a.id::text,
          jsonb_build_object('type','payment_started','attemptId',a.id,'rail',a.rail)
          FROM checkout_attempts a JOIN selected o ON o.id=a.order_id WHERE a.started_at IS NOT NULL
        UNION ALL SELECT p.settled_at, 4, p.rail || ':' || p.reference,
          jsonb_build_object('type','payment_verified','attemptId',p.attempt_id,
            'rail',p.rail,'reference',p.reference,'disposition',p.disposition)
          FROM checkout_payments p JOIN checkout_attempts a ON a.id=p.attempt_id JOIN selected o ON o.id=a.order_id
        UNION ALL SELECT j.created_at, 5, j.order_id::text, jsonb_build_object('type','fulfillment_queued')
          FROM checkout_fulfillment_jobs j JOIN selected o ON o.id=j.order_id
        UNION ALL SELECT j.fulfilled_at, 6, j.order_id::text, jsonb_build_object('type','entitlement_granted')
          FROM checkout_fulfillment_jobs j JOIN selected o ON o.id=j.order_id WHERE j.fulfilled_at IS NOT NULL
        UNION ALL SELECT r.created_at, 7, r.reference,
          jsonb_build_object('type','refund_verified','reference',r.reference,'amount',r.amount::text,'currency','usd')
          FROM checkout_stripe_refunds r JOIN selected o ON o.id=r.order_id
        UNION ALL SELECT log.occurred_at, 8, log.id::text,
          jsonb_build_object('type','merchant_recheck','action',log.action,'attemptId',a.id)
          FROM checkout_reconciliation_actions log JOIN checkout_attempts a ON a.id=log.attempt_id
          JOIN selected o ON o.id=a.order_id
        UNION ALL SELECT (d.snapshot->>'issuedAt')::timestamptz, 9, d.id::text,
          jsonb_build_object('type',CASE WHEN d.refund_reference IS NULL THEN 'invoice_issued' ELSE 'credit_note_issued' END,
            'reference',d.id)
          FROM checkout_invoice_documents d JOIN selected o ON o.id=d.order_id
      )
      SELECT data || jsonb_build_object('occurredAt',occurred_at) AS event
      FROM events ORDER BY occurred_at,sort_key,event_id
    `, [orderId, merchantId]);
    if (!rows.length) throw new CheckoutError("order_not_found", 404);
    return { order: await this.view(orderId, true), timeline: rows.map(({ event }) => event) };
  }

  async recordMerchantRecheck(attempt: Attempt, action: "refresh_stripe" | "link_stellar_transaction") {
    await this.pool.query(`
      INSERT INTO checkout_reconciliation_actions (id,attempt_id,action) VALUES ($1,$2,$3)
    `, [randomUUID(), attempt.id, action]);
  }
}
