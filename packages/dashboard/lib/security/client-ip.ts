import { isIP } from "node:net";

/**
 * The client address as seen by our own reverse proxy.
 *
 * X-Forwarded-For is APPENDED to by Caddy/Traefik, so the leftmost entry is
 * whatever the caller sent — attacker-controlled, and taking it let anyone
 * defeat an IP-keyed rate limit by varying the header. The rightmost entry is
 * the one our proxy added, i.e. the peer it actually accepted the connection
 * from.
 */
export function clientIp(request: { headers: { get(name: string): string | null } }): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const hops = (forwarded ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => hop.length > 0);
  if (hops.length > 0) return hops[hops.length - 1];

  // No XFF at all — a self-hosted install with no reverse proxy, which
  // docker-compose ships. Collapsing everyone into one "unknown" bucket would
  // rate-limit the whole instance as a single caller, so fall back to any
  // other per-client signal before doing that.
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  return "unknown";
}

/** `address` when it is a plain IP address, without a port; otherwise null. */
export function parseIp(address: string): string | null {
  const bare =
    /^(?:\[(.+)\]|(\d+\.\d+\.\d+\.\d+))(?::\d+)?$/.exec(address)?.slice(1).find(Boolean) ?? address;
  // A zone id ("fe80::1%eth0") is local to one host.
  return isIP(bare) !== 0 && !bare.includes("%") ? bare : null;
}

/**
 * The key per-address limits count a request under: the IPv4 address, or the
 * /64 of an IPv6 one, which is what a single client is usually assigned.
 */
export function clientIpKey(request: Parameters<typeof clientIp>[0]): string {
  return networkOf(clientIp(request));
}

/** The same key for an address; "unknown" when it is not one. */
export function networkOf(address: string): string {
  const ip = parseIp(address);
  if (!ip) return "unknown";
  if (isIP(ip) === 4) return ip;

  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) return mapped;
  // The URL parser writes every form of an address the same way.
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = Array(8 - left.length - right.length).fill("0");
  return `${[...left, ...zeros, ...right].slice(0, 4).join(":")}::/64`;
}
