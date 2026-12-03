import assert from "node:assert/strict";
import { rpc } from "@stellar/stellar-sdk";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const network = "stellar:testnet";

export interface StellarTerms {
  network: string;
  asset: string;
  currency: string;
  payTo: string;
  amount: string;
}

export interface StellarCheckoutAttempt {
  buyerToken: string;
  attempt: { paymentUrl: string };
  quote: { options: { stellar: StellarTerms } };
}

export function checkStellarTerms(terms: StellarTerms | undefined, recipient: string, cap: string) {
  assert(terms, "No Stellar checkout option");
  assert.equal(terms.network, network);
  assert.equal(terms.asset, USDC_TESTNET_ADDRESS);
  assert.equal(terms.currency, "USDC");
  assert.equal(terms.payTo, recipient, "Offer recipient differs from the expected seller");
  assert(/^[1-9][0-9]{0,15}$/.test(terms.amount) && BigInt(terms.amount) <= BigInt(cap),
    "Offer exceeds the testnet checkout spending cap");
}

export async function submitStellar(
  order: StellarCheckoutAttempt,
  secret: string,
  saveSignature?: (signature: string) => Promise<void>,
) {
  const terms = order.quote.options.stellar;
  const client = new x402Client()
    .register(network, new ExactStellarScheme(createEd25519Signer(secret, network)))
    .registerPolicy((_version, requirements) => requirements.filter((entry) =>
      entry.network === network && entry.scheme === "exact" && entry.asset === terms.asset &&
      entry.payTo === terms.payTo && entry.amount === terms.amount));
  let signed: string | undefined;
  const payingFetch = wrapFetchWithPayment(async (input, init) => {
    const request = new Request(input, { ...init, redirect: "error", signal: AbortSignal.timeout(100_000) });
    const signature = request.headers.get("PAYMENT-SIGNATURE");
    if (signature) {
      assert(!signed, "A second payment authorization was attempted");
      await saveSignature?.(signature);
      signed = signature;
    }
    return fetch(request);
  }, client);
  let response: Response | undefined;
  try {
    response = await payingFetch(order.attempt.paymentUrl, { headers: { Authorization: "Bearer " + order.buyerToken } });
  } catch (error) {
    if (!signed) throw error;
  }
  if (response) assert([200, 202].includes(response.status), "Stellar payment returned HTTP " + response.status);
  assert(signed, "The stock client did not submit a Stellar authorization");
  return signed;
}

export function replayStellar(order: StellarCheckoutAttempt, signature: string) {
  return fetch(order.attempt.paymentUrl, {
    headers: { Authorization: "Bearer " + order.buyerToken, "PAYMENT-SIGNATURE": signature },
    redirect: "error",
    signal: AbortSignal.timeout(100_000),
  });
}

export async function verifyStellarTransaction(hash: string) {
  assert(/^[0-9a-f]{64}$/.test(hash), "Expected a Stellar transaction hash");
  const server = new rpc.Server("https://soroban-testnet.stellar.org", { timeout: 10 });
  const result = await server.getTransaction(hash);
  assert.equal(result.status, rpc.Api.GetTransactionStatus.SUCCESS);
  return result.ledger;
}
