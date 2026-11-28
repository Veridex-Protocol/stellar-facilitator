export function merchantPage(nonce: string) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Veridex Checkout Orders</title></head>
<body>
<main>
<h1>Checkout orders</h1>
<p>Test environment · most recent 30 orders</p>
<form id="orders">
<label for="token">Merchant token</label>
<input id="token" type="password" autocomplete="off" required>
<button type="submit">Load orders</button>
</form>
<p id="status" role="status"></p>
<table>
<caption>Payment and delivery history</caption>
<thead><tr><th scope="col">Order</th><th scope="col">Offer</th><th scope="col">State</th><th scope="col">Payment</th><th scope="col">Delivery</th><th scope="col">Bazaar referral</th></tr></thead>
<tbody id="rows"></tbody>
</table>
</main>
<script nonce="${nonce}">
document.getElementById("orders").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.getElementById("token");
  const status = document.getElementById("status");
  const rows = document.getElementById("rows");
  const token = input.value;
  input.value = "";
  rows.replaceChildren();
  status.textContent = "Loading orders";
  try {
    const response = await fetch("/v1/checkout/merchant/orders", {
      headers: { Authorization: "Bearer " + token }, cache: "no-store", credentials: "omit",
    });
    if (!response.ok) throw new Error();
    const { orders } = await response.json();
    for (const order of orders) {
      const row = rows.insertRow();
      const terms = order.quote.options[order.attempt.rail];
      const payment = order.payments.map((p) => p.reference + " (" + p.disposition + ")").join(", ") ||
        order.attempt.reference || "";
      const cells = [order.id, order.quote.title + " " + order.quote.offerVersion, order.status,
        terms.amount + " " + terms.currency + " atomic units" + (payment ? " · " + payment : "") +
          (order.refundedAmountCents !== "0" ? " · refunded " + order.refundedAmountCents + " USD cents" : ""),
        order.fulfilledAt ? order.fulfillmentCount + " data pass · " + order.fulfilledAt : "Pending",
        order.attributionId ?? "Direct"];
      for (const value of cells) row.insertCell().textContent = value;
    }
    status.textContent = orders.length ? orders.length + " orders loaded" : "No orders yet";
  } catch {
    status.textContent = "Could not load orders. Check the merchant token and try again.";
  }
});
</script>
</body>
</html>`;
}
