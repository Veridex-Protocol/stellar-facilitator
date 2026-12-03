# Veridex Checkout pilot

Checkout publishes one merchant-approved Data Pass in Bazaar. A buyer can pay
with Stellar x402 exact using testnet USDC, or use Stripe-hosted card checkout
when the merchant configures a Stripe sandbox. The same Postgres order model
handles both rails. Application secrets and order records stay with the operator.

For separate merchant and buyer roles, start with the
[Stellar testnet Checkout quickstart](checkout-quickstart.md).

## Start a local node

From a clean clone with Node 22+ and Docker Compose 2.24.4+:

```sh
npm run checkout:node
npm run checkout:prepare:usdc
```

The first command bootstraps testnet wallets if `.env` is absent, creates
local Checkout credentials, and builds the loopback-only Docker stack. Configure
settings in `.env.checkout.local` using [the example](../.env.checkout.example).
Compose retains orders across a restart. Use `npm run checkout:node -- status`
to check the services and `npm run checkout:node -- down` to stop them while
keeping their data. The merchant page is
`http://localhost:3005/v1/checkout/merchant`. The generated merchant token is
in `.env.checkout.node.local`.

The second command prepares a Circle USDC trustline for each of the two local
testnet accounts. Use the buyer's public address with the
[Circle testnet faucet](https://faucet.circle.com/) to obtain play funds.

Test the Stellar rail after funding the buyer:

```sh
CHECKOUT_PROOF_REPORT=checkout-proof.json npm run checkout:proof -- --stellar
```

For both rails, set the Stripe test key and account in `.env.checkout.local`.
Run `npm run checkout:stripe:listen` in a separate terminal. Once the CLI is
ready, run `npm run checkout:node` again so the Gateway loads the webhook
secret. Run `npm run checkout:proof` and use the test-card URL it prints.
The proof reads the same Bazaar offer for both rails, verifies their merchant
order rows, repeats the signed Stellar request, and refreshes the Stripe
receipt from its provider. The JSON excludes buyer credentials, entitlements,
checkout URLs, and Stripe references. Review the report before sharing it.

The stock client and checkout services pin Stellar SDK 16.4.0 LTS for
[Protocol 30 XDR](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide).

The [recorded Stellar run](evidence/checkout-stellar-testnet-2026-11-26.json)
shows a real testnet USDC settlement recovered across a Gateway restart.
Two reconciliation retries kept one payment and one entitlement in Postgres.
The report covers Stellar only.

## Use an authenticated Stripe CLI profile

For native development, the Gateway can create and verify sandbox Checkout
Sessions through Stripe CLI. Run `stripe login`, select the sandbox, and check
that `stripe whoami` shows test mode. Use that sandbox account ID as
`CHECKOUT_STRIPE_ACCOUNT`. Set `CHECKOUT_STRIPE_MODE=direct` and
`CHECKOUT_STRIPE_TRANSPORT=cli` in the ignored local config. Leave the API key
field empty.

Run `npm run checkout:stripe:listen` from the same account on the host.
It writes the signing secret to `.env.checkout.webhook.local`. Start the
Gateway natively on that host with `GATEWAY_HOST=127.0.0.1` and a matching
loopback `CHECKOUT_BASE_URL`. Load the local Checkout and webhook env files
into the Gateway process. Set `CHECKOUT_DATABASE_URL`, `FACILITATOR_URL`,
and `BAZAAR_URL` to addresses the native Gateway can reach and point Bazaar's
`CHECKOUT_OFFER_SOURCE` back to the Gateway. The rest of the stack can run
in Compose if its endpoints are reachable from the host and Bazaar can reach
the native Gateway. For the Gateway binary and upstream config, see the
[Gateway quickstart](gateway-quickstart.md).

Use the API key transport for Docker deployments and Stripe Connect. The native
CLI transport uses sandbox requests for session creation, verification, and
refund reads. Initiate test refunds in the Stripe Dashboard or CLI, then use
**Refresh Stripe** in the merchant detail view to reconcile them.

## Run the pilot

Follow the [testnet quickstart](quickstart.md) to configure the existing stack.
Use a funded Stellar testnet buyer that holds testnet USDC and a seller that can
receive it. The normal demo may use a different asset. Checkout uses the stock
Stellar x402 package's testnet USDC contract.

Add the following to the Gateway environment or the Compose environment. For
the public pilot, use an HTTPS Gateway origin and configure the ingress to pass
the raw webhook body and x402 payment headers through unchanged.

| Variable | Purpose |
| --- | --- |
| `CHECKOUT_ENABLED=true` | Mount the pilot routes and start the worker. |
| `CHECKOUT_BASE_URL` | Gateway origin, such as `https://checkout.example.com` or `http://localhost:3005` for local testing. |
| `CHECKOUT_DATABASE_URL` | Postgres connection with a persistent volume. For Compose the default is its existing Postgres service. For native execution, set this or `DATABASE_URL`. |
| `CHECKOUT_MERCHANT_ID` | Stable merchant slug for orders and referrals. |
| `CHECKOUT_PILOT_TOKEN` | Credential for the partner's buyer backend to create orders. |
| `CHECKOUT_MERCHANT_TOKEN` | Separate credential for merchant order reads and reconciliation. |
| `CHECKOUT_TOKEN_SECRET` | Server-only secret used for per-order buyer credentials and referrals. Keep it consistent across replicas and restarts. |
| `CHECKOUT_SELLER_ADDRESS` | Stellar testnet address receiving the payment. |
| `CHECKOUT_STRIPE_MODE` | `disabled` for Stellar only, `direct` for the sandbox’s own account, or `connect` for a merchant connected account. The local Compose overlay defaults to `disabled`. |
| `CHECKOUT_STRIPE_TRANSPORT` | `api` by default, or `cli` for direct sandbox mode on a native loopback Gateway. |
| `CHECKOUT_STRIPE_ACCOUNT` | Test account ID (`acct_…`) matching the selected Stripe mode. |
| `CHECKOUT_STRIPE_SECRET_KEY` | API transport test-mode key authorized to create and retrieve Checkout Sessions and charges. Direct mode also verifies the account via Stripe. |
| `CHECKOUT_STRIPE_WEBHOOK_SECRET` | Test webhook signing secret. The local listener writes it to an ignored file. |
| `CHECKOUT_STELLAR_RPC_URL` | Trusted Stellar testnet Soroban RPC. Defaults to Stellar's public testnet endpoint. |
| `CHECKOUT_USD_CENTS`, `CHECKOUT_USDC_ATOMIC` | Fixed prices in their respective units. Default to 500 cents and 50,000,000 USDC atomic units. |
| `CHECKOUT_OFFER_VERSION`, `CHECKOUT_DATA_JSON` | Version and private JSON content. Bump the offer version when changing the product or terms. |

Generate a different random value of at least 32 characters for each Veridex
token or signing secret. Keep them in the server or pilot buyer backend. The
merchant token stays in memory in the merchant page. Changing the signing
secret invalidates issued buyer tokens. Keep the configured merchant, Stripe
account and public origin stable while orders are pending.

In Bazaar, set `CHECKOUT_OFFER_SOURCE` to the trusted Gateway origin
(`http://gateway:3005` in Compose). Enable `MCP_CHECKOUT_OFFERS_ENABLED=true` in
the MCP server to expose `discover_checkout_offers`. This tool lists public
offers. Checkout creation remains in the buyer application so the MCP server
does not need the pilot token or a signing key.

For a hosted node, configure a matching test event destination for the direct
account or events on connected accounts, with `checkout.session.completed`
and `checkout.session.expired` sent to
`POST /v1/checkout/stripe/webhook`. The endpoint verifies the signed raw body
and uses Stripe's API to confirm the current Session and captured charge. The
Stripe return page tells the buyer to return to their application.

## Buy and reconcile one offer

1. Read `GET /discovery/offers?q=pass&rail=stellar` on Bazaar. When configured,
   both options are returned on the same offer. Preserve the signed referral when starting
   checkout from that result.
2. Send `POST /v1/checkout/orders` on the offer's Gateway with bearer pilot
   authorization and an `Idempotency-Key` UUID. The JSON body contains
   `offerId`, `offerVersion`, `rail` (`stripe` or `stellar`), and optionally
   the `referral` from Bazaar. Save the response's `buyerToken`, `statusUrl`,
   and `attempt.paymentUrl`. Reuse the same body and key when retrying this
   request.
3. On the Stripe route, POST to `attempt.paymentUrl` with the buyer bearer token
   and send the buyer to the returned `checkoutUrl`. For Stellar, GET the
   payment URL with the buyer token using an x402 v2 client, as shown below.
4. Poll the order's `statusUrl` with the buyer token. A `paid` order can still
   be waiting for its entitlement. A `fulfilled` order contains the data pass.
   Reopening the fulfilled order returns the same entitlement.
5. Open `/v1/checkout/merchant` on the Gateway, enter the merchant token, and
   compare the order, payment reference, referral ID, and fulfillment status.
   The same view data is available from `GET /v1/checkout/merchant/orders`.
   Its fulfillment count reflects the persisted entitlement row. Merchants
   can request a provider refresh for an existing Stripe order using
   `POST /v1/checkout/merchant/orders/:id/refresh-stripe`. Refresh also reconciles
   succeeded Stripe refunds against the original charge. Pending and failed
   refunds do not increase the total, and duplicate refreshes keep one record
   per refund. To initiate a refund, use the merchant's Stripe dashboard.

With the [buyer SDK](guide/buyer.md), the Stellar request is:

```ts
import { createVeridexClient } from "@veridex/stellar";

const client = createVeridexClient({
  network: "stellar:testnet",
  privateKey: process.env.BUYER_SECRET_KEY!,
});
const response = await client.fetch(order.attempt.paymentUrl, {
  headers: { Authorization: `Bearer ${order.buyerToken}` },
});
if (response.status !== 200 && response.status !== 202) {
  throw new Error(`Checkout returned HTTP ${response.status}`);
}
// Use the stored statusUrl for later reads. Do not start a new payment on 202.
```

Use a separate order to test the other rail. Before a payment attempt starts
you can also switch the active order via `POST /v1/checkout/orders/:id/rail`
with the buyer token and `{"rail":"stellar"}` or `{"rail":"stripe"}`. Started
attempts stay tied to their original rail. An open Stellar attempt accepts the
signed x402 request once, binds its payer and authorization nonce to that
attempt, and never automatically submits again. The stock x402 envelope signs
the transfer terms. The order ID and resource URL are checkout-side bindings.

## Recovery and verification

Payment confirmation inserts one accepted payment and creates one pending
fulfillment job in the same Postgres transaction. The worker runs on boot and
on a timer. It locks jobs with `SKIP LOCKED` and creates the entitlement and
completes the job in one transaction. The entitlement is keyed by order ID.
This pilot grants a local data pass. An external delivery adapter will need
merchant-side idempotency using that same order ID.

If a Stellar submission is ambiguous and the facilitator returned a hash, the
worker retries ledger reads by that hash. If the hash was lost before it was
saved, the operator can look up the original transaction and provide it to
`POST /v1/checkout/merchant/stellar/:attemptId/reconcile` with the merchant
bearer token and `{"transactionHash":"…"}`. Recovery checks the successful
ledger envelope, payer nonce, recipient, USDC asset, amount, and transfer event.
It cannot use a different payment to complete the order. After expiration, a
settlement dated outside the quote window is retained for reconciliation without
creating an entitlement.

The Postgres suite exercises signed Stripe events, concurrent Stellar
submissions, payment recovery, worker restarts, and late payments using provider
fixtures. Run it against a disposable local Postgres database:

```bash
cd gateway-service
CHECKOUT_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres npm test -- --run
```

For hosted pilot evidence, record the release commit, both verified payment
references, the matching order states, and one ambiguous Stellar recovery.
Keep buyer tokens and the data pass out of public artifacts. Stellar refund
reconciliation, chargebacks, a fee ledger, hosted deployment, and live
payments are future release work. A Bazaar referral is a recorded acquisition source for this
pilot. Fee eligibility will require merchant agreement and independent order
and refund reconciliation.

## Connect checkout operators

Each operator can run a Gateway, Bazaar, and persistent Postgres database on
their own infrastructure. Give each installation its own Stripe configuration,
Stellar seller and sponsorship keys, and Checkout secrets. For two local nodes,
use separate clones, distinct `CHECKOUT_COMPOSE_PROJECT` values, and distinct
`BAZAAR_HOST_PORT`, `BAZAAR_P2P_HOST_PORT`, `BAZAAR_P2P_WS_HOST_PORT`,
`FACILITATOR_HOST_PORT`, `DEMO_SERVER_HOST_PORT`, and `GATEWAY_HOST_PORT`.
Set each `CHECKOUT_BASE_URL` to its published Gateway origin.

Bazaar can aggregate offers from up to eight explicitly configured operators.
Set the following on a Bazaar node and restart it:

```dotenv
CHECKOUT_OFFER_SOURCES='[{"operatorId":"local","source":"http://gateway:3005","checkoutOrigin":"https://checkout.one.example"},{"operatorId":"peer","source":"https://checkout.two.example","checkoutOrigin":"https://checkout.two.example"}]'
```

- `source` is where Bazaar fetches the public listing. `checkoutOrigin` is the
  client-facing origin the listing is allowed to advertise.
- A failing operator is reported in `unavailableOperators`. Other operators'
  offers remain discoverable. Operators may use the same offer slug without
  colliding because the configured operator ID identifies the source.
- A buyer sends credentials only to the chosen operator. Each node owns its
  quotes, orders, payments, and delivery jobs. No keys or order state are shared.
- This is trusted operator discovery over HTTP. Existing
  [signed libp2p federation](federation.md) covers settlement-backed resource
  listings. The Checkout operator list has no automatic peer admission.

### Missing transaction hash and the merchant reconciliation queue

For new Stellar attempts, Checkout persists the latest testnet ledger sequence
and the payer authorization fingerprint before asking the facilitator to settle.
If the Gateway loses the hash, the worker scans for transfers of the quoted
asset between the original payer and merchant. A matching event only identifies
a candidate. Checkout retrieves the full transaction and verifies the original
nonce, transfer terms, successful result, and settlement event before granting
access. Recovery reads the ledger and never submits another transaction.

The starting ledger and pagination cursor survive restarts. Each scan reads a
bounded page and pauses when a matching event is present but its full receipt
is still indexing. If the RPC no longer holds the required ledger range or the
24-hour automatic search window has elapsed, the attempt stays in the queue
for manual review. Attempts created before this change without an anchor still
need the original hash. Configure the same trusted testnet RPC across replicas.
Use the original hash if manual recovery is necessary.

From the merchant page, search by exact order ID, Bazaar attribution ID, or
payment reference and open the order to inspect its timeline. Toggle the
reconciliation queue to see pending, unknown and late settlements with their
current reason. The detail page can refresh a known Stripe charge or verify
an existing Stellar transaction, and records merchant rechecks in the timeline.
Merchant responses omit buyer entitlements and checkout URLs.

The JSON endpoints are `GET /v1/checkout/merchant/orders`,
`GET /v1/checkout/merchant/reconciliation`, and
`GET /v1/checkout/merchant/orders/:id`. Lists accept `q`, `limit` (1–50), and
`before` using the previous page's `nextCursor`.

The [Stellar hash-loss proof](evidence/checkout-stellar-hash-loss-2026-11-28.json)
records a testnet purchase where a proxy discarded the successful facilitator
response. The Gateway found the original transfer, and a replay of the signed
request returned the same data pass. After restarting the Gateway, the merchant
timeline still showed one payment and one delivery, and the order was out of
the queue. This proof covers Stellar testnet. Stripe retries are tested using
payment fixtures.

## Invoices for humans and agents

Open a paid order in the merchant timeline to issue its invoice. The form
supports the issuer name, optional buyer name, brand text, heading, accent
color, standard or compact layout, and footer. Download the printable HTML
to open it in a browser and print it, or download the JSON for reconciliation.

For integrations, send the merchant bearer token and JSON to
`POST /v1/checkout/merchant/orders/:id/invoice`:

```json
{
  "issuer": { "name": "Example Merchant", "address": ["Example address"] },
  "buyer": { "name": "Example Buyer" },
  "branding": {
    "brand": "Example",
    "title": "Data Pass Invoice",
    "accentColor": "#214C60",
    "layout": "compact",
    "footer": "Thank you."
  }
}
```

An order needs an accepted payment. Repeating the request returns the first
invoice with the same ID, issuer, buyer, totals, and branding. Set these
values before issuing. Optional buyer details appear in both formats, so
include only the billing details needed on the invoice.

List documents with `GET /v1/checkout/orders/:id/invoices` using the buyer
token for that order, or use `/v1/checkout/merchant/orders/:id/invoices` with
the merchant token. Append `/:documentId` to fetch a single JSON snapshot
and use `?format=html` for the printable view. Exported docs never include
the bearer token, the Checkout URL, or the entitlement content.

Agents can use the schema at `GET /v1/checkout/invoice-schema` and check
`schemaVersion` for `veridex.checkout.document/v1`. Amounts are decimal strings
in atomic units. A total of `"500"` USD at two decimals is 5.00 USD. A total
of `"50000000"` USDC at seven decimals is 5.0000000 USDC. Reconcile amounts
within each currency. Documents contain either the Stripe session reference
or the verified Stellar asset, network, and transaction hash.

A confirmed Stripe refund creates one linked credit note when the refund is
reconciled, or at invoice issuance if the refund is already on record.
Pending refunds leave the invoice unchanged. Credit note amounts are positive
and agents subtract them from the original total in the same currency.
The original snapshot stays unchanged. Stellar refund credit notes and
jurisdiction-specific invoice numbering and tax fields are outside this
test pilot.
