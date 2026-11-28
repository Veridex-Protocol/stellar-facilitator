import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { type Invoice, type InvoiceInput, invoiceDocument } from "./invoice.js";
import { CheckoutError, type Order } from "./model.js";

export const invoiceSchema = `
CREATE TABLE IF NOT EXISTS checkout_invoice_documents (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES checkout_orders(id),
  refund_reference text UNIQUE REFERENCES checkout_stripe_refunds(reference),
  snapshot jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS checkout_one_invoice_per_order
  ON checkout_invoice_documents(order_id) WHERE refund_reference IS NULL;
CREATE INDEX IF NOT EXISTS checkout_invoice_documents_order
  ON checkout_invoice_documents(order_id);
`;

export async function writeInvoice(db: PoolClient, order: Order, terms: InvoiceInput) {
  let invoice = await existingInvoice(db, order.id);
  if (!invoice) {
    const { rows: [payment] } = await db.query<{ rail: "stripe" | "stellar"; reference: string; paidAt: Date }>(`
      SELECT rail, reference, settled_at AS "paidAt" FROM checkout_payments
      WHERE attempt_id=$1 AND disposition='accepted'
    `, [order.acceptedAttemptId]);
    if (!payment) throw new CheckoutError("invoice_order_unpaid", 409);
    const quoted = order.quote.options[payment.rail];
    if (!quoted) throw new CheckoutError("invoice_payment_terms_missing", 409);
    const total = quoted.rail === "stripe"
      ? { currency: "USD", amount: quoted.amount, decimals: 2 } as const
      : { currency: "USDC", amount: quoted.amount, decimals: 7 } as const;
    const draft = invoiceDocument.parse({
      schemaVersion: "veridex.checkout.document/v1", id: randomUUID(),
      kind: "invoice", status: "paid", environment: "test", orderId: order.id,
      issuedAt: new Date().toISOString(), paidAt: payment.paidAt.toISOString(),
      ...terms, totals: [total],
      lineItems: [{ sku: order.quote.fulfillment.sku, description: order.quote.title, quantity: 1, total }],
      payment: quoted.rail === "stripe" ? { rail: "stripe", reference: payment.reference } : {
        rail: "stellar", reference: payment.reference, network: quoted.network, asset: quoted.asset,
      },
    });
    if (draft.kind !== "invoice") throw new Error("Expected invoice snapshot");
    await db.query("INSERT INTO checkout_invoice_documents (id,order_id,snapshot) VALUES ($1,$2,$3)", [
      draft.id, order.id, draft,
    ]);
    invoice = draft;
  }
  await writeStripeCreditNotes(db, order.id, invoice);
  return invoice;
}

export async function existingInvoice(db: PoolClient, orderId: string) {
  const { rows } = await db.query<{ snapshot: Invoice }>(`
    SELECT snapshot FROM checkout_invoice_documents WHERE order_id=$1 AND refund_reference IS NULL
  `, [orderId]);
  return rows[0]?.snapshot;
}

export async function writeStripeCreditNotes(db: PoolClient, orderId: string, invoice: Invoice | undefined) {
  if (!invoice || invoice.payment.rail !== "stripe") return;
  const { rows } = await db.query<{ reference: string; amount: string; createdAt: Date }>(`
    SELECT r.reference, r.amount::text, r.created_at AS "createdAt"
    FROM checkout_stripe_refunds r LEFT JOIN checkout_invoice_documents d ON r.reference=d.refund_reference
    WHERE r.order_id=$1 AND d.id IS NULL ORDER BY r.created_at, r.reference
  `, [orderId]);
  for (const refund of rows) {
    const total = { currency: "USD", amount: refund.amount, decimals: 2 } as const;
    const { paidAt: _paidAt, ...base } = invoice;
    const credit = invoiceDocument.parse({
      ...base, kind: "credit_note", status: "credited", id: randomUUID(),
      issuedAt: new Date().toISOString(), invoiceId: invoice.id,
      refund: { reference: refund.reference, confirmedAt: refund.createdAt.toISOString() },
      totals: [total], lineItems: [{ ...invoice.lineItems[0], total }],
    });
    await db.query(`
      INSERT INTO checkout_invoice_documents (id,order_id,refund_reference,snapshot)
      VALUES ($1,$2,$3,$4) ON CONFLICT (refund_reference) DO NOTHING
    `, [credit.id, orderId, refund.reference, credit]);
  }
}
