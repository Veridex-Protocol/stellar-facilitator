import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { P2PNode } from "../p2p/node.js";
import {
  OPERATOR_TOPIC, OPERATOR_TTL_MS, OperatorDirectory, operatorAnnouncement, operatorEndpoints, readOperatorAnnouncement,
} from "../p2p/operator-directory.js";

const nodes: P2PNode[] = [];
const directories: string[] = [];
const endpoints = operatorEndpoints("https://bazaar.example.test", "https://pay.example.test")!;
const now = 1_800_000_000_000;

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((node) => node.stop()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("operator directory", () => {
  it("accepts fresh public HTTPS advertisements bound to their gossip author", () => {
    const peer = "operator-one";
    const entry = operatorAnnouncement(peer, endpoints, now);
    expect(readOperatorAnnouncement(entry, peer, now)).toEqual(entry);
    expect(readOperatorAnnouncement(entry, "different-peer", now)).toBeUndefined();
    expect(readOperatorAnnouncement({ ...entry, network: "stellar:pubnet" }, peer, now)).toBeUndefined();
    for (const url of ["not a URL", "https://127.0.0.1", "http://pay.example.test", "https://user@pay.example.test", "https://pay.example.test/settle"]) {
      expect(readOperatorAnnouncement({ ...entry, facilitatorUrl: url }, peer, now)).toBeUndefined();
    }
    expect(readOperatorAnnouncement(entry, peer, now + OPERATOR_TTL_MS)).toBeUndefined();
    expect(readOperatorAnnouncement(entry, peer, now - 60_000)).toBeUndefined();
  });

  it("ignores old records and drops expired operators", () => {
    const directory = new OperatorDirectory();
    const peer = "operator-one";
    const fresh = operatorAnnouncement(peer, endpoints, now);
    directory.receive(fresh, now);
    directory.receive(operatorAnnouncement(peer, { ...endpoints, facilitatorUrl: "https://old.example.test" }, now - 1000), now);
    expect(directory.list(now)).toEqual([{ ...fresh, expiresAt: now + OPERATOR_TTL_MS, verification: "gossip-signed" }]);
    expect(directory.list(now + OPERATOR_TTL_MS)).toEqual([]);
  });

  it("discovers a peer from a configured bootstrap and retains its peer ID across restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bazaar-operator-test-"));
    directories.push(dir);
    const identityFile = join(dir, "identity");
    const base = { listenAddrs: ["/ip4/127.0.0.1/tcp/0"], heartbeatIntervalMs: 250, maxMissedHeartbeats: 3 };
    const operator = new P2PNode({ ...base, identityFile, operatorEndpoints: endpoints });
    nodes.push(operator);
    await operator.start();
    const peerId = operator.getPeerId();
    const address = operator["libp2p"].getMultiaddrs()[0].toString();
    const observer = new P2PNode({ ...base, bootstrapPeers: [address] });
    nodes.push(observer);
    await observer.start();

    await expect.poll(() => observer.listOperators(), { timeout: 6_000 }).toEqual([
      expect.objectContaining({ peerId, ...endpoints, verification: "gossip-signed" }),
    ]);

    // GossipSub signs the message as the observer. Claiming the original
    // operator's ID in the body cannot replace the real record.
    const forged = operatorAnnouncement(peerId, { ...endpoints, facilitatorUrl: "https://forged.example.test" });
    await observer["libp2p"].services.pubsub.publish(OPERATOR_TOPIC, Buffer.from(JSON.stringify(forged)));
    await sleep(300);
    expect(operator.getNodeInfo().operator?.facilitatorUrl).toBe(endpoints.facilitatorUrl);
    expect(operator.listOperators()).toHaveLength(1);

    await operator.stop();
    const restarted = new P2PNode({ ...base, identityFile, operatorEndpoints: endpoints });
    nodes.push(restarted);
    await restarted.start();
    expect(restarted.getPeerId()).toBe(peerId);
    expect((await stat(identityFile)).mode & 0o777).toBe(0o600);
  }, 15_000);
});
