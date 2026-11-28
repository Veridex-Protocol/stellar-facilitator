import { createHash } from "node:crypto";
import { Address, FeeBumpTransaction, Networks, nativeToScVal, scValToNative, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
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
  constructor(readonly resourceServer: x402ResourceServer, private readonly ledger: Pick<rpc.Server, "getTransaction" | "getLatestLedger" | "getHealth" | "getEvents">) {}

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
    const { sequence } = await this.ledger.getLatestLedger();
    if (!Number.isSafeInteger(sequence) || sequence <= 0 || sequence > 2_147_483_647) {
      throw new CheckoutError("stellar_recovery_anchor_unavailable", 503);
    }
    return { ...authorization, requirements, scanLedger: sequence };
  }

  async recover(order: Order, attempt: Attempt): Promise<{
    proof?: PaymentProof;
    progress?: { ledger: number; cursor: string | null; reason?: string };
  }> {
    const { scanLedger, scanCursor, payer } = attempt;
    if (scanLedger === null || !payer) return {};
    const stalled = (reason: string) => ({ progress: { ledger: scanLedger, cursor: scanCursor, reason } });
    if (attempt.startedAt && Date.now() - attempt.startedAt.getTime() > 24 * 60 * 60_000) {
      return stalled("automatic_recovery_window_elapsed");
    }
    const health = await this.ledger.getHealth();
    if (health.oldestLedger > scanLedger) return stalled("rpc_history_no_longer_retained");
    if (health.latestLedger < scanLedger) return {};
    const terms = order.quote.options.stellar;
    const endLedger = Math.min(scanLedger + 256, health.latestLedger + 1);
    const limit = 8;
    const filters: rpc.Api.EventFilter[] = [{
      type: "contract",
      contractIds: [terms.asset],
      topics: [[
        nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
        Address.fromString(payer).toScVal().toXDR("base64"),
        Address.fromString(terms.payTo).toScVal().toXDR("base64"),
        "**",
      ]],
    }];
    const page = await this.ledger.getEvents(scanCursor
      ? { cursor: scanCursor, filters, limit }
      : { startLedger: scanLedger, endLedger, filters, limit });
    if (page.oldestLedger > scanLedger) return stalled("rpc_history_no_longer_retained");

    for (const reference of new Set(page.events.map((event) => event.txHash.toLowerCase()))) {
      const tx = await this.ledger.getTransaction(reference);
      // An event can be visible before the full receipt. Revisit this page.
      if (tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return {};
      if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) continue;
      let auth;
      try {
        auth = exactAuthorization(tx.envelopeXdr, terms, true);
      } catch {
        continue;
      }
      if (auth.payer === payer && auth.authorizationId === attempt.authorizationId) {
        return { proof: this.verifiedProof(order, attempt, reference, tx) };
      }
    }
    if (page.events.length >= limit) {
      if (!page.cursor || page.cursor === scanCursor) throw new CheckoutError("stellar_recovery_cursor_stalled", 502);
      return { progress: { ledger: Math.max(scanLedger, page.events.at(-1)!.ledger), cursor: page.cursor } };
    }
    // A partial page exhausts the requested range. Keep its last ledger as
    // overlap to handle RPC replicas indexing at different speeds.
    const lastScanned = Math.min(scanCursor ? health.latestLedger : endLedger - 1, page.latestLedger);
    return { progress: { ledger: Math.max(scanLedger, lastScanned), cursor: null } };
  }

  async inspect(order: Order, attempt: Attempt, reference: string): Promise<PaymentProof | undefined> {
    if (!stellarHash.test(reference)) throw new CheckoutError("invalid_stellar_hash", 400);
    const tx = await this.ledger.getTransaction(reference);
    if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) return;
    return this.verifiedProof(order, attempt, reference, tx);
  }

  private verifiedProof(order: Order, attempt: Attempt, reference: string, tx: rpc.Api.GetSuccessfulTransactionResponse): PaymentProof {
    if (!stellarHash.test(reference)) throw new CheckoutError("invalid_stellar_hash", 400);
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
