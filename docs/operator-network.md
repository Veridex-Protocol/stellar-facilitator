# Host a Bazaar and facilitator node

Each operator runs Bazaar, a Stellar testnet `exact` facilitator, and a
Postgres database. Bazaar shares a signed description of the operator's
service URLs over libp2p. Peers expose the descriptions they have received in
their local operator directories. Each operator keeps its keys, database,
catalog policy, and settlement infrastructure.

## 1. Start the operator

Use a host with Node.js 22+, Docker Compose 2.24.4+, and outbound access to npm
and Stellar testnet. Point two DNS names at the host. Allow inbound TCP 80 and
443 for HTTPS and TCP 4001 for libp2p. Use a directly reachable DNS record
for libp2p when your HTTPS DNS record is behind a CDN.

```sh
git clone https://github.com/Veridex-Protocol/stellar-facilitator.git
cd stellar-facilitator
cp .env.operator.example .env.operator.local
chmod 600 .env.operator.local
```

Set `OPERATOR_BAZAAR_DOMAIN` and `OPERATOR_FACILITATOR_DOMAIN` to your two DNS
names. If the peer port uses a separate DNS record, set `OPERATOR_P2P_HOST`.
Set `BAZAAR_P2P_HOST_PORT` if you forward a port other than 4001.

```sh
npm run operator:node -- up
```

The command bootstraps local testnet keys and a database password in `.env`
when needed. The Compose profile starts Caddy for public HTTPS, publishes
libp2p TCP directly, and binds the Bazaar and facilitator admin HTTP ports to
loopback. Use a separate Compose project per operator. The default project
name is `veridex-operator`. Set `OPERATOR_COMPOSE_PROJECT` consistently to
choose another. For an existing HTTPS ingress, use `npm run operator:node --
core` and map the public domains to the loopback backends. Apply the path and
method allowlists from the [Caddy config](../deploy/Caddyfile.operator).

```sh
curl -fsS https://bazaar.your-domain.example/discovery/node
curl -fsS https://pay.your-domain.example/supported
npm run operator:node -- status
```

The first response includes the public peer ID and `bootstrapAddresses`. The
second reports the facilitator's actual schemes, network, and sponsorship
state. Use those terms when configuring an x402 seller.

## 2. Join an existing mesh or start one

Obtain a complete address from a peer's `GET /discovery/node` response.
Copy it to `P2P_BOOTSTRAP_PEERS` in `.env.operator.local`. Include the peer ID
at the end of the address. For example:

```dotenv
P2P_BOOTSTRAP_PEERS=/dns4/seed.example.org/tcp/4001/p2p/<seed-peer-id>
```

Separate multiple addresses with commas. Run `npm run operator:node -- up`
again to apply the settings. A seed can be any reachable operator. To start
a new mesh, bring up the first operator with an empty bootstrap list and give
its full address to the next operator. Each node retries its configured seeds
in the background when a connection drops. List several reachable seeds to
reduce reliance on any one host.

Request `GET /discovery/operators` on a peer to find the new operator. The
first advertisement may take one 30-second announcement interval after
connection. The response includes the operator's peer ID, network, Bazaar and
facilitator origins, and expiry time. Local entries have `verification: local`.
Remote entries have `verification: gossip-signed` and expire two minutes
after issue time when refreshes stop. The directory is a bounded local view
that repopulates from gossip after restart. [Bazaar OpenAPI](openapi/bazaar.yaml)

```sh
curl -fsS https://bazaar.seed.example/discovery/operators
```

## 3. Use a discovered node

Check the operator's HTTPS `/discovery/node` response for the advertised peer
ID. Read the facilitator's `/supported` response before choosing it for an
integration. Use the operator's Bazaar `/discovery/search` and
`/discovery/resources` to find paid resources. [Seller guide](guide/seller.md)

An operator advertisement identifies the gossip author and conveys
self-reported service locations. It grants no authority over listings or
payments. Bazaar does not fetch the advertised URLs when importing entries.
Settlement-backed catalog entries continue through the separate signed
catalog protocol, with seller or delegate signatures, ledger checks, and live
payment-term validation. For a private directory, set
`P2P_AUTHORIZED_PEER_IDS` to the allowed publishers. This filters incoming
advertisements and catalog messages rather than restricting transport access.
[Catalog federation](federation.md)

To sell a digital offer using Checkout, configure the Gateway with the merchant
guide. To include another operator's offers in a local Bazaar, explicitly
configure its trusted HTTPS Gateway origin with `CHECKOUT_OFFER_SOURCES`.
[Checkout setup](checkout-pilot.md#connect-checkout-operators)

## 4. Keep the operator online

- Retain the `bazaar-peer-identity` volume to keep the same public peer ID
  across redeploys. Back it up privately along with the operator database,
  facilitator outbox, certificate storage, and local configuration files.
  Give each running operator its own identity and fee sponsorship keys.
- Use `npm run operator:node -- check` after setup to validate Compose config
  without printing the expanded secrets. `npm run operator:node -- down`
  stops the stack and retains its volumes.
- Keep write routes, channel recovery, and metrics on the private side of
  the ingress. Set rate limits for your testnet sponsor budget and monitor
  readiness, settlement failures, and outbox age.
  [Deployment and operations](deployment.md)
