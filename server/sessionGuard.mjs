import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { hostnameOf, isAllowedHostname } from "./hostGuard.mjs";

const loopback = ip => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip);
const secret = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const matchSecret = (actual, expected) => secret(actual) && secret(expected) &&
  timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));

/**
 * Default: explicitly opted-in, directly local, same-origin read-only requests only.
 * Optional authenticated-gateway mode is stricter: no anonymous direct fallback.
 * The backend remains loopback-bound. The private gateway must authenticate the
 * owner, validate the exact ingress peer, and overwrite all forwarded headers.
 */
export function sessionsRequestAllowed(req, env = process.env) {
  const headers = req.headers;
  const host = hostnameOf(headers.host);
  const site = headers["sec-fetch-site"];
  if (env.MAESTRO_SESSIONS !== "1" || !loopback(req.socket.remoteAddress) ||
      !loopback(req.socket.localAddress) || !isAllowedHostname(host, []) ||
      (site && !["same-origin", "none"].includes(site))) return false;

  const gatewayMode = Object.hasOwn(env, "MAESTRO_SESSIONS_GATEWAY_TOKEN") ||
    Object.hasOwn(env, "MAESTRO_SESSIONS_GATEWAY_PEER");
  const forwarded = headers["x-forwarded-for"];
  let origin;
  if (headers.origin !== undefined) {
    try { origin = new URL(headers.origin); } catch { return false; }
    if (!["http:", "https:"].includes(origin.protocol) || origin.host !== headers.host) return false;
  }

  if (!gatewayMode) {
    return !String(forwarded ?? "").split(",").map(v => v.trim()).filter(Boolean).some(ip => !loopback(ip));
  }

  // A Colima gateway reaches the backend over loopback, but reports its real
  // ingress NAT peer. Require one exact peer instead of accepting a CIDR or
  // trusting an arbitrary forwarded chain. A malformed setting fails closed.
  const peer = env.MAESTRO_SESSIONS_GATEWAY_PEER;
  return host === "maestro.localhost" &&
    typeof peer === "string" && isIP(peer) !== 0 &&
    typeof forwarded === "string" && forwarded === peer &&
    headers["x-forwarded-host"] === headers.host &&
    headers["x-forwarded-proto"] === "https" &&
    (!origin || origin.protocol === "https:") &&
    matchSecret(headers["x-maestro-sessions-gateway"], env.MAESTRO_SESSIONS_GATEWAY_TOKEN);
}

/** Saved data is owner-only: no direct opt-in preview fallback. Writes require
 * the browser's exact HTTPS same-origin signal and JSON content type. */
export function savedRequestAllowed(req, env = process.env) {
  if (!env.MAESTRO_SESSIONS_GATEWAY_TOKEN || !env.MAESTRO_SESSIONS_GATEWAY_PEER || !sessionsRequestAllowed(req, env)) return false;
  if (req.method === "GET") return true;
  return req.headers.origin === "https://" + req.headers.host &&
    req.headers["sec-fetch-site"] === "same-origin" &&
    String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() === "application/json";
}
