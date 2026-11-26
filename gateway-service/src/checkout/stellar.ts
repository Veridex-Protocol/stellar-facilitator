import { createHash } from "node:crypto";
import { Address, FeeBumpTransaction, Networks, scValToNative, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import type { x402ResourceServer } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { CheckoutError, type Attempt, type Order, type PaymentProof, type Terms } from "./model.js";

export const stellarHash = /^[0-9a-f]{64}$/;
type StellarTerms = Extract<Terms, { rail: "stellar" }>;

export function exactAuthorization(envelope: string | xdr.TransactionEnvelope, terms: StellarTerms, allowFeeBump = false) {
  try {
    const decoded = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
    if (decoded instanceof FeeBumpTransaction && !allowFeeBump) throw new Error();
    const tx = decoded instanceof FeeBumpTransaction ? decoded.innerTransaction : decoded;
    const [op] = tx.operations;
    if (tx.operations.length !== 1 || op.type !== "invokeHostFunction" ||
        op.func.switch().name !== "hostFunctionTypeInvokeContract") throw new Error();
    const fn = op.func.invokeContract();
    const [from, to, amount] = fn.args().map((arg) => scValToNative(arg));
    if (Address.fromScAddress(fn.contractAddress()).toString() !== terms.asset ||
        fn.functionName().toString() !== "transfer" || fn.args().length !== 3 ||
        typeof from !== "string" || from === to || to !== terms.payTo || amount !== BigInt(terms.amount)) throw new Error();
    const auth = (op.auth ?? []).filter((entry) => {
      const credential = entry.credentials();
      return credential.switch().name === "sorobanCredentialsAddress" &&
        Address.fromScAddress(credential.address().address()).toString() === from;
    });
    if (auth.length !== 1) throw new Error();
    const nonce = auth[0].credentials().address().nonce().toString();
    return { payer: from, authorizationId: createHash("sha256").update(terms.network + ":" + from + ":" + nonce).digest("hex") };
  } catch {
    throw new CheckoutError("invalid_stellar_authorization", 400);
  }
}

export class StellarCheckout {
  constructor(readonly resourceServer: x402ResourceServer, private readonly ledger: Pick<rpc.Server, "getTransaction">) {}

  async challenge(order: Order, attempt: Attempt) {
    const terms = order.quote.options.stellar;
    const requirement = await this.resourceServer.buildPaymentRequirementsFromOptions([{
      scheme: "exact",
      network: terms.network,
      price: { asset: terms.asset, amount: terms.amount },
      payTo: terms.payTo,
      maxTimeoutSeconds: 60,
    }], {});
    return this.resourceServer.createPaymentRequiredResponse(requirement, {
      url: order.quote.baseUrl + "/v1/checkout/stellar/" + attempt.id,
      description: order.quote.title,
      mimeType: "application/json",
    });
  }

  async verify(order: Order, attempt: Attempt, payload: PaymentPayload) {
    const challenge = await this.challenge(order, attempt);
    if (payload.x402Version !== 2 || payload.resource?.url !== challenge.resource.url) {
      throw new CheckoutError("payment_challenge_mismatch", 400);
    }
    const requirements = this.resourceServer.findMatchingRequirements(challenge.accepts, payload);
    if (!requirements || typeof payload.payload?.transaction !== "string") {
      throw new CheckoutError("payment_challenge_mismatch", 400);
    }
    const authorization = exactAuthorization(payload.payload.transaction, order.quote.options.stellar);
    const verified = await this.resourceServer.verifyPayment(payload, requirements);
    if (!verified.isValid || verified.payer !== authorization.payer) throw new CheckoutError("stellar_verification_failed", 400);
    return { ...authorization, requirements };
  }

  async inspect(order: Order, attempt: Attempt, reference: string): Promise<PaymentProof | undefined> {
    if (!stellarHash.test(reference)) throw new CheckoutError("invalid_stellar_hash", 400);
    const tx = await this.ledger.getTransaction(reference);
    if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) return;
    const terms = order.quote.options.stellar;
    const auth = exactAuthorization(tx.envelopeXdr, terms, true);
    // RPC serializes its int64 ledger timestamp as a string despite the SDK's number type.
    const rawTimestamp: unknown = tx.createdAt;
    const settledAt = typeof rawTimestamp === "string" && /^\d+$/.test(rawTimestamp)
      ? Number(rawTimestamp)
      : rawTimestamp;
    if (tx.txHash.toLowerCase() !== reference || auth.authorizationId !== attempt.authorizationId ||
        auth.payer !== attempt.payer || typeof settledAt !== "number" ||
        !Number.isSafeInteger(settledAt) || settledAt <= 0 || settledAt > 8_640_000_000_000) {
      throw new CheckoutError("stellar_payment_does_not_match_attempt", 409);
    }
    const transfers = (tx.events?.contractEventsXdr ?? []).flat().filter((event) => {
      const eventId = event.contractId();
      if (!eventId || event.type().name !== "contract" ||
          Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(eventId)).toString() !== terms.asset) return false;
      const body = event.body().v0();
      const [symbol, from, to] = body.topics().map((topic) => scValToNative(topic));
      if (symbol !== "transfer" || from !== auth.payer || to !== terms.payTo) return false;
      const data = scValToNative(body.data());
      const amount = data instanceof Map ? data.get("amount")
        : data && typeof data === "object" ? data.amount
        : data;
      return amount === BigInt(terms.amount);
    });
    if (transfers.length !== 1) throw new CheckoutError("stellar_transfer_does_not_match_quote", 409);
    return { rail: "stellar", reference, settledAt: new Date(settledAt * 1000) };
  }
}
