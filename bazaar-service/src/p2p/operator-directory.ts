import { isIP } from "node:net";
import { z } from "zod";

export const OPERATOR_TOPIC = "/veridex/bazaar/operators/1";
export const OPERATOR_TTL_MS = 120_000;
export const MAX_OPERATOR_MESSAGE_BYTES = 2_048;
const MAX_REMOTE_OPERATORS = 256;
const CLOCK_SKEW_MS = 15_000;

const serviceOrigin = z.string().max(300).url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const host = url.hostname;
  return url.protocol === "https:" && url.href === url.origin + "/" &&
    host.includes(".") && !isIP(host) && !/\.(?:localhost|local|internal)\.?$/.test(host);
}, "Expected a public HTTPS service origin").transform((value) => new URL(value).origin);

const endpoints = z.object({
  bazaarUrl: serviceOrigin,
  facilitatorUrl: serviceOrigin,
}).strict();

const announcement = endpoints.extend({
  version: z.literal(1),
  network: z.literal("stellar:testnet"),
  peerId: z.string().min(8).max(120),
  issuedAt: z.number().int().positive().safe(),
}).strict();

export type OperatorEndpoints = z.infer<typeof endpoints>;
type OperatorAnnouncement = z.infer<typeof announcement>;

export function operatorEndpoints(bazaarUrl?: string, facilitatorUrl?: string): OperatorEndpoints | undefined {
  return bazaarUrl || facilitatorUrl ? endpoints.parse({ bazaarUrl, facilitatorUrl }) : undefined;
}

export function operatorAnnouncement(peerId: string, urls: OperatorEndpoints, now = Date.now()): OperatorAnnouncement {
  return { version: 1, network: "stellar:testnet", peerId, issuedAt: now, ...urls };
}

export function readOperatorAnnouncement(value: unknown, signedAuthor: string, now = Date.now()) {
  const parsed = announcement.safeParse(value);
  if (!parsed.success || parsed.data.peerId !== signedAuthor ||
      parsed.data.issuedAt > now + CLOCK_SKEW_MS || parsed.data.issuedAt + OPERATOR_TTL_MS <= now) return;
  return parsed.data;
}

function describe(record: OperatorAnnouncement, verification: "local" | "gossip-signed") {
  return {
    ...record,
    expiresAt: record.issuedAt + OPERATOR_TTL_MS,
    verification,
  };
}

export class OperatorDirectory {
  private readonly remote = new Map<string, OperatorAnnouncement>();
  private local?: OperatorAnnouncement;

  publishLocal(record: OperatorAnnouncement) {
    this.local = record;
  }

  receive(record: OperatorAnnouncement, now = Date.now()) {
    this.prune(now);
    const previous = this.remote.get(record.peerId);
    if (previous && previous.issuedAt >= record.issuedAt) return;
    if (!previous && this.remote.size >= MAX_REMOTE_OPERATORS) return;
    this.remote.set(record.peerId, record);
  }

  list(now = Date.now()) {
    this.prune(now);
    const records = Array.from(this.remote.values(), (record) => describe(record, "gossip-signed"));
    if (this.local) records.push(describe(this.local, "local"));
    return records.sort((a, b) => a.peerId.localeCompare(b.peerId));
  }

  localRecord(now = Date.now()) {
    this.prune(now);
    return this.local ? describe(this.local, "local") : null;
  }

  private prune(now: number) {
    if (this.local && this.local.issuedAt + OPERATOR_TTL_MS <= now) this.local = undefined;
    for (const [id, record] of this.remote) {
      if (record.issuedAt + OPERATOR_TTL_MS <= now) this.remote.delete(id);
    }
  }
}
