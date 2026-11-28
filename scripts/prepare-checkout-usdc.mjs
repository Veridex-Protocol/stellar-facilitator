// Prepare the two existing pilot accounts for Circle USDC on Stellar testnet.
import assert from "node:assert/strict";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";

const asset = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
assert.equal(asset.contractId(Networks.TESTNET), USDC_TESTNET_ADDRESS);
assert.equal(process.env.STELLAR_NETWORK, "testnet", "STELLAR_NETWORK must be testnet");
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org", { timeout: 12_000 });

for (const role of ["BUYER", "SELLER"]) {
  const publicKey = process.env[role + "_ADDRESS"];
  const secret = process.env[role + "_SECRET_KEY"];
  if (!publicKey || !secret) throw new Error(role + " testnet account is missing from the environment");
  const key = Keypair.fromSecret(secret);
  assert.equal(key.publicKey(), publicKey, role + " key and address differ");
  let account = await horizon.loadAccount(publicKey);
  const trustline = () => account.balances.find((balance) =>
    balance.asset_code === asset.getCode() && balance.asset_issuer === asset.getIssuer());
  if (!trustline()) {
    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
    }).addOperation(Operation.changeTrust({ asset })).setTimeout(60).build();
    transaction.sign(key);
    await horizon.submitTransaction(transaction);
    account = await horizon.loadAccount(publicKey);
  }
  const balance = trustline();
  if (!balance || !balance.is_authorized) throw new Error(role + " USDC trustline is unavailable");
  console.log(role.toLowerCase() + " " + publicKey + " USDC balance " + balance.balance);
}
