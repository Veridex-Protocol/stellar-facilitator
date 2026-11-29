import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CheckoutError } from "./model.js";

const run = promisify(execFile);

/** Native sandbox transport for an operator's authenticated Stripe CLI profile. */
export const fetchThroughStripeCli: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method;
  const headers = new Headers(init?.headers);
  const creatingSession = method === "POST" && url.pathname === "/v1/checkout/sessions";
  const reading = method === "GET" && (
    ["/v1/account", "/v1/refunds"].includes(url.pathname) ||
    /^\/v1\/checkout\/sessions\/cs_test_[A-Za-z0-9]+$/.test(url.pathname)
  );
  if (url.origin !== "https://api.stripe.com" || url.username || url.password || url.hash ||
      headers.has("Stripe-Account") || (!creatingSession && !reading)) {
    throw new CheckoutError("invalid_stripe_cli_request", 502);
  }

  const args = [creatingSession ? "post" : "get", url.pathname, "--color", "off"];
  const version = headers.get("Stripe-Version");
  if (version) args.push("--stripe-version", version);
  // Pass query and form parameters as separate CLI arguments, never through a shell.
  for (const [key, value] of url.searchParams) args.push("-d", key + "=" + value);
  if (creatingSession) {
    const idempotencyKey = headers.get("Idempotency-Key");
    if (!(init?.body instanceof URLSearchParams) || !idempotencyKey) {
      throw new CheckoutError("invalid_stripe_cli_request", 502);
    }
    args.push("--confirm", "--idempotency", idempotencyKey);
    for (const [key, value] of init.body) args.push("-d", key + "=" + value);
  }

  const { STRIPE_API_KEY: ignored, ...env } = process.env;
  try {
    const { stdout } = await run("stripe", args, {
      env: { ...env, STRIPE_NO_AUTO_UPDATE: "1" },
      timeout: 10_000,
      signal: init?.signal ?? undefined,
      maxBuffer: 1024 * 1024,
    });
    const response = JSON.parse(stdout);
    if (response?.error) throw new CheckoutError("stripe_unavailable", 502);
    return Response.json(response);
  } catch {
    // CLI errors can include provider records or request arguments.
    throw new CheckoutError("stripe_unavailable", 502);
  }
};
