import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const key = process.env.CHECKOUT_STRIPE_SECRET_KEY;
const mode = process.env.CHECKOUT_STRIPE_MODE;
const cli = process.env.CHECKOUT_STRIPE_TRANSPORT === "cli";
if (cli ? mode !== "direct" : (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key ?? "") || !["direct", "connect"].includes(mode))) {
  throw new Error("Configure a test Stripe API key and direct or connect mode in .env.checkout.local");
}
const origin = new URL(process.env.CHECKOUT_BASE_URL ?? "http://localhost:3005");
if (!["localhost", "127.0.0.1"].includes(origin.hostname) || origin.username || origin.password) {
  throw new Error("This listener only forwards to a local Checkout origin");
}
const destination = new URL("/v1/checkout/stripe/webhook", origin);
const forward = mode === "direct" ? "--forward-to" : "--forward-connect-to";
const { STRIPE_API_KEY: ignored, ...env } = process.env;
const child = spawn("stripe", [
  "--color", "off", "listen", "--events", "checkout.session.completed,checkout.session.expired",
  forward, destination.href,
], {
  env: { ...env, ...(cli ? {} : { STRIPE_API_KEY: key }), STRIPE_NO_AUTO_UPDATE: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let stored;
for (const stream of [child.stdout, child.stderr]) {
  createInterface({ input: stream }).on("line", async (line) => {
    const secret = line.match(/whsec_[A-Za-z0-9]+/)?.[0];
    if (secret && !stored) {
      stored = secret;
      const path = ".env.checkout.webhook.local";
      const temporary = path + "." + randomUUID() + ".local";
      try {
        await writeFile(temporary, "CHECKOUT_STRIPE_WEBHOOK_SECRET=" + secret + "\n", { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
        console.error("Stripe listener is ready. Restart Checkout so it reads the local webhook secret.");
      } catch {
        console.error("Unable to write the local Stripe webhook secret");
        child.kill("SIGTERM");
        process.exitCode = 1;
      }
    }
    if (line) console.error(line.replace(/(?:whsec_|sk_test_|rk_test_)[A-Za-z0-9]+/g, "[redacted]"));
  });
}
child.on("error", (error) => { console.error("Unable to start Stripe CLI:", error.code); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode ||= code ?? 0; });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
