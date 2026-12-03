// Prepare Circle USDC on Stellar testnet for the local pilot or a separate buyer.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";

const asset = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
assert.equal(asset.contractId(Networks.TESTNET), USDC_TESTNET_ADDRESS);
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org", { timeout: 12_000 });

const flags = process.argv.slice(2);
if (flags.length === 1 && flags[0] === "--new-buyer") {
  const secret = process.env.BUYER_SECRET_KEY;
  const key = secret ? Keypair.fromSecret(secret) : Keypair.random();
  if (!secret) {
    await writeFile(".env.checkout.buyer.local", "BUYER_SECRET_KEY=" + key.secret() + "\n", { mode: 0o600, flag: "wx" });
  }
  await fundBuyerAccount(key.publicKey());
  await prepare("BUYER", key);
} else {
  assert(flags.length === 0 || (flags.length === 1 && flags[0] === "--seller-only"),
    "Use --seller-only to prepare the merchant wallet");
  assert.equal(process.env.STELLAR_NETWORK, "testnet", "STELLAR_NETWORK must be testnet");
  for (const role of flags.length ? ["SELLER"] : ["BUYER", "SELLER"]) {
    const publicKey = process.env[role + "_ADDRESS"];
    const secret = process.env[role + "_SECRET_KEY"];
    if (!publicKey || !secret) throw new Error(role + " testnet account is missing from the environment");
    const key = Keypair.fromSecret(secret);
    assert.equal(key.publicKey(), publicKey, role + " key and address differ");
    await prepare(role, key);
  }
}

async function fundBuyerAccount(address) {
  try {
    await horizon.loadAccount(address);
    return;
  } catch (error) {
    if (error.response?.status !== 404) throw error;
  }
  const result = await fetch("https://friendbot.stellar.org/?addr=" + address, {
    redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (!result.ok && !/already funded|op_already_exists/i.test(await result.text())) {
    throw new Error("Friendbot returned HTTP " + result.status + ". Run the wallet command again to reuse the same address.");
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      await horizon.loadAccount(address);
      return;
    } catch (error) {
      if (error.response?.status !== 404) throw error;
    }
    await sleep(2_000);
  }
  throw new Error("Buyer account is not visible on Horizon yet. Run the wallet command again.");
}

async function prepare(role, key) {
  const publicKey = key.publicKey();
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
