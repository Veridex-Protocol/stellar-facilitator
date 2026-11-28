export function merchantPage(nonce: string) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Veridex Checkout Orders</title></head>
<body>
<main>
<h1>Checkout orders</h1>
<p>Test environment</p>
<form id="orders">
<label for="token">Merchant token</label>
<input id="token" type="password" autocomplete="off">
<label for="search">Order ID, attribution ID, or payment reference</label>
<input id="search" type="search" maxlength="160">
<label for="queue"><input id="queue" type="checkbox"> Reconciliation queue only</label>
<button type="submit">Load orders</button>
<button type="button" id="lock">Clear session</button>
</form>
<p id="status" role="status"></p>
<table>
<caption>Payment and delivery history</caption>
<thead><tr><th scope="col">Order</th><th scope="col">Offer</th><th scope="col">State</th><th scope="col">Payment</th><th scope="col">Delivery</th><th scope="col">Bazaar referral</th></tr></thead>
<tbody id="rows"></tbody>
</table>
<button id="next" type="button" hidden>Next orders</button>
<section id="details" aria-label="Order timeline" tabindex="-1" hidden></section>
</main>
<script nonce="${nonce}">
const root = "/v1/checkout/merchant";
const byId = (id) => document.getElementById(id);
const status = byId("status");
const rows = byId("rows");
const details = byId("details");
const next = byId("next");
let token = "";
let cursor = null;
let filter = "";
let queueOnly = false;
let requestVersion = 0;

const reasons = {
  settlement_needs_review: "Payment received outside the order window. Review the receipt.",
  provider_confirmation_pending: "Waiting for the original payment to confirm.",
  transaction_hash_required: "Enter the original Stellar transaction hash.",
  rpc_history_no_longer_retained: "The RPC history expired. Find the original transaction with a ledger explorer.",
  automatic_recovery_window_elapsed: "Automatic recovery ended. Verify the original transaction.",
  stellar_rpc_recheck_pending: "Stellar lookup failed. Checkout will retry the same ledger range.",
  searching_stellar: "Looking for the original Stellar authorization.",
  submission_in_progress: "Stellar submission is in progress.",
  stripe_session_reference_pending: "Waiting for the original Stripe session reference.",
};
function label(value) {
  return value.replaceAll("_", " ");
}
async function api(path, method = "GET", data) {
  if (!token) throw new Error("Enter the merchant token first.");
  const response = await fetch(root + path, {
    method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    cache: "no-store", credentials: "omit", body: data ? JSON.stringify(data) : undefined,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.code ? label(body.code) : "Could not reach Checkout.");
  return body;
}
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
async function showOrder(id) {
  const version = ++requestVersion;
  status.textContent = "Loading order timeline";
  try {
    const { order, timeline } = await api("/orders/" + encodeURIComponent(id));
    if (version !== requestVersion) return;
    details.hidden = false;
    const list = element("ol", "");
    for (const event of timeline) {
      const fields = [event.occurredAt, label(event.type), event.rail, event.reference,
        event.disposition, event.amount && event.amount + " " + event.currency, event.action && label(event.action)];
      list.append(element("li", fields.filter(Boolean).join(" · ")));
    }
    details.replaceChildren(element("h2", "Timeline for " + id), list);
    if (order.attempt.rail === "stripe" && order.attempt.reference) {
      const refresh = element("button", "Refresh Stripe payment and refunds");
      refresh.type = "button";
      refresh.addEventListener("click", () => reconcile("/orders/" + id + "/refresh-stripe", id, refresh));
      details.append(refresh);
    }
    if (order.attempt.rail === "stellar" && ["unknown", "pending"].includes(order.attempt.state)) {
      const form = element("form", "");
      const input = element("input", "");
      input.required = true;
      input.pattern = "[0-9a-fA-F]{64}";
      input.maxLength = 64;
      const caption = element("label", "Original Stellar transaction hash ");
      caption.append(input);
      const button = element("button", "Verify existing transaction");
      form.append(caption, button);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void reconcile("/stellar/" + order.attempt.id + "/reconcile", id, button,
          { transactionHash: input.value.toLowerCase() });
      });
      details.append(form);
    }
    if (order.payments.some((payment) => payment.disposition === "accepted")) {
      const { documents } = await api("/orders/" + id + "/invoices");
      if (version !== requestVersion) return;
      details.append(invoicePanel(id, documents));
    }
    status.textContent = "Order timeline loaded";
    details.focus();
  } catch (error) {
    if (version === requestVersion) status.textContent = error.message;
  }
}
function invoicePanel(orderId, documents) {
  const panel = element("section", "");
  panel.append(element("h3", "Invoice and credit notes"));
  const path = "/orders/" + orderId;
  if (documents.length) {
    const list = element("ul", "");
    for (const document of documents) {
      const item = element("li", (document.kind === "invoice" ? "Invoice " : "Credit note ") + document.id + " ");
      for (const [format, text] of [["html", "Download printable HTML"], ["json", "Download agent JSON"]]) {
        const button = element("button", text);
        button.type = "button";
        button.addEventListener("click", () => downloadInvoice(path, document.id, format));
        item.append(button);
      }
      list.append(item);
    }
    panel.append(list);
    return panel;
  }
  const form = element("form", "");
  function field(name, text, { required = false, maxLength = 120, type = "text", value = "" } = {}) {
    const label = element("label", text + " ");
    const input = element("input", "");
    input.name = name;
    input.type = type;
    input.maxLength = maxLength;
    input.required = required;
    input.value = value;
    label.append(input);
    form.append(label, element("br", ""));
  }
  field("issuer", "Issuer name", { required: true });
  field("buyer", "Buyer name (optional)");
  field("brand", "Brand name (optional)");
  field("title", "Invoice heading", { value: "Invoice", required: true });
  field("accentColor", "Accent color", { value: "#242424", type: "color" });
  field("footer", "Footer note (optional)", { maxLength: 400 });
  const layoutLabel = element("label", "Layout ");
  const layout = element("select", "");
  layout.name = "layout";
  for (const [value, text] of [["standard", "Standard"], ["compact", "Compact"]]) {
    const option = element("option", text);
    option.value = value;
    layout.append(option);
  }
  layoutLabel.append(layout);
  const submit = element("button", "Issue invoice");
  form.append(layoutLabel, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const values = new FormData(form);
    const value = (key) => String(values.get(key) ?? "").trim() || undefined;
    void reconcile(path + "/invoice", orderId, submit, {
      issuer: { name: value("issuer") },
      buyer: value("buyer") ? { name: value("buyer") } : undefined,
      branding: { title: value("title"), brand: value("brand"), accentColor: value("accentColor"),
        layout: value("layout"), footer: value("footer") },
    });
  });
  panel.append(form);
  return panel;
}
async function downloadInvoice(path, id, format) {
  const version = requestVersion;
  try {
    const response = await fetch(root + path + "/invoices/" + encodeURIComponent(id) + "?format=" + format, {
      headers: { Authorization: "Bearer " + token }, cache: "no-store", credentials: "omit",
    });
    if (!response.ok) throw new Error("Could not download invoice");
    const content = await response.blob();
    if (version !== requestVersion) return;
    const url = URL.createObjectURL(content);
    const link = element("a", "");
    link.href = url;
    link.download = "checkout-" + id + "." + format;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  } catch (error) {
    if (version === requestVersion) status.textContent = error.message;
  }
}
async function reconcile(path, id, button, data) {
  const version = ++requestVersion;
  button.disabled = true;
  status.textContent = "Checking the original payment";
  try {
    await api(path, "POST", data);
    if (version === requestVersion) await showOrder(id);
  } catch (error) {
    if (version === requestVersion) status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
async function loadOrders(before) {
  const version = ++requestVersion;
  details.hidden = true;
  details.replaceChildren();
  rows.replaceChildren();
  next.hidden = true;
  status.textContent = "Loading orders";
  try {
    const params = new URLSearchParams();
    if (filter) params.set("q", filter);
    if (before) params.set("before", before);
    const path = queueOnly ? "/reconciliation" : "/orders";
    const { orders, nextCursor } = await api(path + "?" + params);
    if (version !== requestVersion) return;
    cursor = nextCursor;
    next.hidden = !cursor;
    for (const order of orders) {
      const row = rows.insertRow();
      const button = element("button", order.id);
      button.type = "button";
      button.addEventListener("click", () => showOrder(order.id));
      row.insertCell().append(button);
      const terms = order.quote.options[order.attempt.rail];
      const payment = order.payments.map((p) => p.reference + " (" + p.disposition + ")").join(", ") ||
        order.attempt.reference || "";
      const cells = [order.quote.title + " " + order.quote.offerVersion,
        label(order.status) + (order.reconciliationReason ? " · " + reasons[order.reconciliationReason] : ""),
        terms.amount + " " + terms.currency + " atomic units" + (payment ? " · " + payment : "") +
          (order.refundedAmountCents !== "0" ? " · refunded " + order.refundedAmountCents + " USD cents" : ""),
        order.fulfilledAt ? order.fulfillmentCount + " data pass · " + order.fulfilledAt : "Pending",
        order.attributionId ?? "Direct"];
      for (const value of cells) row.insertCell().textContent = value;
    }
    status.textContent = orders.length ? orders.length + " orders loaded" : "No matching orders";
  } catch (error) {
    if (version === requestVersion) status.textContent = error.message;
  }
}
byId("orders").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = byId("token");
  if (input.value) token = input.value;
  input.value = "";
  filter = byId("search").value.trim();
  queueOnly = byId("queue").checked;
  void loadOrders(null);
});
next.addEventListener("click", () => { if (cursor) void loadOrders(cursor); });
byId("lock").addEventListener("click", () => {
  ++requestVersion;
  token = "";
  cursor = null;
  byId("token").value = "";
  rows.replaceChildren();
  details.replaceChildren();
  details.hidden = true;
  next.hidden = true;
  status.textContent = "Merchant session cleared";
});
</script>
</body>
</html>`;
}
