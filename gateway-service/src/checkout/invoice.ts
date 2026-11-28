import { z } from "zod";

const label = z.string().trim().min(1).max(120);
const note = z.string().trim().min(1).max(400);
const party = z.object({
  name: label,
  address: z.array(label).max(5).optional(),
}).strict();
const branding = z.object({
  title: label.default("Invoice"),
  brand: label.optional(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#242424"),
  layout: z.enum(["standard", "compact"]).default("standard"),
  footer: note.optional(),
}).strict();
export const invoiceInput = z.object({
  issuer: party,
  buyer: party.optional(),
  branding: branding.default(() => branding.parse({})),
}).strict();

const atomic = z.string().regex(/^[1-9][0-9]*$/);
const money = z.discriminatedUnion("currency", [
  z.object({ currency: z.literal("USD"), amount: atomic, decimals: z.literal(2) }).strict(),
  z.object({ currency: z.literal("USDC"), amount: atomic, decimals: z.literal(7) }).strict(),
]);
const payment = z.discriminatedUnion("rail", [
  z.object({ rail: z.literal("stripe"), reference: z.string().regex(/^cs_test_[A-Za-z0-9]+$/) }).strict(),
  z.object({
    rail: z.literal("stellar"),
    reference: z.string().regex(/^[0-9a-f]{64}$/),
    network: z.literal("stellar:testnet"),
    asset: z.string().regex(/^C[A-Z2-7]{55}$/),
  }).strict(),
]);
const fields = {
  schemaVersion: z.literal("veridex.checkout.document/v1"),
  id: z.uuid(),
  orderId: z.uuid(),
  environment: z.literal("test"),
  issuedAt: z.iso.datetime(),
  issuer: party,
  buyer: party.optional(),
  branding,
  totals: z.tuple([money]),
  lineItems: z.tuple([z.object({ sku: label, description: label, quantity: z.literal(1), total: money }).strict()]),
  payment,
};
export const invoiceDocument = z.discriminatedUnion("kind", [
  z.object({
    ...fields, kind: z.literal("invoice"), status: z.literal("paid"), paidAt: z.iso.datetime(),
  }).strict(),
  z.object({
    ...fields, kind: z.literal("credit_note"), status: z.literal("credited"), invoiceId: z.uuid(),
    refund: z.object({ reference: z.string().regex(/^re_[A-Za-z0-9]+$/), confirmedAt: z.iso.datetime() }).strict(),
  }).strict(),
]);
export type InvoiceInput = z.infer<typeof invoiceInput>;
export type InvoiceDocument = z.infer<typeof invoiceDocument>;
export type Invoice = Extract<InvoiceDocument, { kind: "invoice" }>;
export const invoiceJsonSchema = z.toJSONSchema(invoiceDocument, { io: "output" });

function escape(value: string) {
  return value.replace(/[&<>"']/g, (symbol) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[symbol]!);
}

function formatMoney({ amount, decimals, currency }: z.infer<typeof money>) {
  const digits = amount.padStart(decimals + 1, "0");
  return digits.slice(0, -decimals) + "." + digits.slice(-decimals) + " " + currency;
}

export function renderInvoice(document: InvoiceDocument) {
  const html = escape;
  const { branding: theme } = document;
  const title = document.kind === "invoice" ? theme.title : "Credit note";
  const formattedTotal = formatMoney(document.totals[0]);
  const address = (party: InvoiceDocument["issuer"]) => [party.name, ...(party.address ?? [])].map(html).join("<br>");
  const payment = document.payment;
  const reference = payment.rail === "stellar"
    ? '<a href="https://stellar.expert/explorer/testnet/tx/' + html(payment.reference) + '">' + html(payment.reference) + "</a>"
    : html(payment.reference);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(title)} · ${html(document.id)}</title>
<style>
body{font:1rem/1.5 system-ui,sans-serif;color:#171717;background:#fff;margin:0}
main{max-width:48rem;margin:auto;padding:${theme.layout === "compact" ? "1rem" : "2rem"}}
header{border-block-start:4px solid ${theme.accentColor};padding-block-start:1rem}
h1,h2,p{margin-block-start:0} h1{margin-block-end:.3rem}
dl{display:grid;grid-template-columns:minmax(6rem,auto) 1fr;gap:.35rem 1rem}
dt{font-weight:600}dd{margin:0;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%}th,td{padding:.5rem;text-align:left;border-bottom:1px solid #bbb}
caption{text-align:left;font-weight:600;margin-bottom:.3rem}
address{font-style:normal}footer{margin-block-start:2rem;white-space:pre-wrap}
@media print{main{max-width:none;padding:0}table,dl,address{break-inside:avoid}}
</style></head><body><main>
<header>${theme.brand ? "<p>" + html(theme.brand) + "</p>" : ""}<h1>${html(title)}</h1><p>Test environment · ${document.status === "paid" ? "Paid" : "Credited"}</p></header>
<dl><dt>Document ID</dt><dd>${html(document.id)}</dd><dt>Order ID</dt><dd>${html(document.orderId)}</dd>
<dt>Issued</dt><dd><time datetime="${html(document.issuedAt)}">${html(document.issuedAt)}</time></dd>
${document.kind === "invoice"
    ? '<dt>Paid</dt><dd><time datetime="' + html(document.paidAt) + '">' + html(document.paidAt) + "</time></dd>"
    : "<dt>Original invoice</dt><dd>" + html(document.invoiceId) + "</dd>" +
      "<dt>Refund reference</dt><dd>" + html(document.refund.reference) + "</dd>" +
      '<dt>Refund confirmed</dt><dd><time datetime="' + html(document.refund.confirmedAt) + '">' +
        html(document.refund.confirmedAt) + "</time></dd>"}
<dt>Payment reference</dt><dd>${reference}</dd></dl>
<h2>Issuer</h2><address>${address(document.issuer)}</address>
${document.buyer ? "<h2>Billed to</h2><address>" + address(document.buyer) + "</address>" : ""}
<table><caption>Line items</caption><thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Amount</th></tr></thead>
<tbody>${document.lineItems.map((item) => "<tr><td>" + html(item.description) + "</td><td>" +
    item.quantity + "</td><td>" + html(formatMoney(item.total)) + "</td></tr>").join("")}</tbody>
<tfoot><tr><th scope="row" colspan="2">${document.kind === "invoice" ? "Total paid" : "Total credited"}</th>
<td>${html(formattedTotal)}</td></tr></tfoot></table>
${theme.footer ? "<footer>" + html(theme.footer) + "</footer>" : ""}
</main></body></html>`;
}
