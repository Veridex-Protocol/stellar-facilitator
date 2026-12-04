import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from "@libp2p/crypto/keys";

/** Load an operator's transport identity, or create it on first boot. */
export async function loadPeerIdentity(path: string) {
  try {
    return privateKeyFromProtobuf(await readFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const key = await generateKeyPair("Ed25519");
  try {
    await writeFile(path, privateKeyToProtobuf(key), { mode: 0o600, flag: "wx" });
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return privateKeyFromProtobuf(await readFile(path));
  }
}
