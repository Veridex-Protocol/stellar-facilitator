# Stellar testnet Checkout quickstart

A merchant publishes a fixed-price Data Pass. A separate buyer discovers it
in Bazaar, pays with a stock Stellar x402 client, and retries the same signed
request twice. Each side uses its own credentials. The merchant verifies a
redacted buyer report against the order timeline and Stellar testnet.

Use Node.js 22 or newer and Docker Compose 2.24.4 or newer on the merchant
host. The buyer needs Node.js and a separate directory or machine.

## 1. Merchant publishes the offer

```sh
git clone https://github.com/Veridex-Protocol/stellar-facilitator.git veridex-merchant
cd veridex-merchant
git checkout stellar-checkout-quickstart-v0.1.0
cat > .env.checkout.local <<'EOF'
CHECKOUT_MERCHANT_ID=quickstart-merchant
CHECKOUT_OFFER_VERSION=v1
CHECKOUT_USDC_ATOMIC=1000000
CHECKOUT_STRIPE_MODE=disabled
EOF
npm run checkout:node
npm run checkout:prepare:usdc -- --seller-only
curl --fail 'http://localhost:3001/discovery/offers?q=data-pass&rail=stellar'
```

The price is **0.10 testnet USDC** in the example. The seller address printed
by the trustline command must match the offer's `payTo` field. The Gateway
publishes the offer as soon as it starts. The default Data Pass contains
sample JSON. Set `CHECKOUT_DATA_JSON` and increment the offer version if you
change the data or price.

Share the Bazaar origin, Gateway origin, seller public address, price, and
`CHECKOUT_PILOT_TOKEN` from `.env.checkout.node.local` with the invited buyer.
Share the pilot token privately. Keep the merchant token, signing secret,
fee sponsor keys, and seller secret on the merchant host.

The Compose quickstart binds to loopback. To run from another machine, either
forward ports 3001 and 3005 through an SSH account on the merchant host or
configure HTTPS ingress on infrastructure you operate. For HTTPS, set
`CHECKOUT_BASE_URL` to the external Gateway origin and restart Checkout before
inviting the buyer. Publish `GET /discovery/offers` on Bazaar and the Checkout
order, status, and Stellar payment routes on the Gateway. Keep merchant routes
and the database behind the private operator connection.
[Hosted setup](checkout-pilot.md#run-the-pilot)

## 2. Buyer funds a separate testnet wallet

```sh
git clone https://github.com/Veridex-Protocol/stellar-facilitator.git veridex-buyer
cd veridex-buyer
git checkout stellar-checkout-quickstart-v0.1.0
npm ci
npm --prefix conformance ci
npm run checkout:buyer:wallet
```

The wallet command creates a fresh testnet key in the ignored
`.env.checkout.buyer.local` file, funds the account with Friendbot, and sets up
its Circle USDC trustline. Repeating the command reuses the wallet. Use the
printed public address to request funds from the Circle faucet. Select
**USDC** and **Stellar Testnet** there. Repeat the wallet command to confirm
the reported USDC balance before paying. [Circle testnet faucet](https://faucet.circle.com/)

Append the following to the buyer env file and fill in the merchant's values.
The two loopback origins work with the local stack or the SSH forwards.
Use the public HTTPS origins for an HTTPS deployment.

```dotenv
CHECKOUT_BASE_URL=http://localhost:3005
CHECKOUT_PROOF_BAZAAR_URL=http://localhost:3001
CHECKOUT_SELLER_ADDRESS=
CHECKOUT_PILOT_TOKEN=
CHECKOUT_PROOF_MAX_USDC_ATOMIC=1000000
```

## 3. Buyer pays and replays the signed request

```sh
npm run checkout:buyer -- buyer-proof.json
```

The buyer checks the Gateway origin, seller, Stellar testnet, Circle USDC,
and configured spending cap before signing. The first command saves the order
key and original authorization under the ignored `.veridex/checkout-first/`
directory. If interrupted, rerun the same command to resume the same order.
Use a fresh output filename if the report was already written. A different
`CHECKOUT_BUYER_RUN` starts a new order and can incur another testnet payment.

The report contains the order ID, ledger number, transaction hash and retry
result. Send `buyer-proof.json` to the merchant. Keep the wallet file and
`.veridex/` directory private.

## 4. Merchant checks delivery and publishes proof

Save the buyer's report in the merchant directory, then run:

```sh
npm run checkout:merchant:verify -- buyer-proof.json merchant-proof.json
```

The verifier checks the buyer's transaction against Stellar testnet and the
merchant order list. The order timeline must contain one accepted payment, one
completed fulfillment job and one entitlement. To inspect it in the browser,
open `http://localhost:3005/v1/checkout/merchant`, enter the merchant token,
and search by the order ID from the report.

Share the redacted merchant report and the transaction link with the tested
release or commit. Open the hash on [Stellar Expert testnet](https://stellar.expert/explorer/testnet).
Use `npm run checkout:node -- down` to stop the stack. The development volume
retains the orders and entitlements.
