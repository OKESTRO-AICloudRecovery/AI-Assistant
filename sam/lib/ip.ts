function normalizeIp(ip: string): string {
  return ip.replace("::ffff:", "").replace("::1", "127.0.0.1").trim();
}

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".").map(Number);

  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }

  return (
    ((parts[0] << 24) >>> 0) +
    ((parts[1] << 16) >>> 0) +
    ((parts[2] << 8) >>> 0) +
    (parts[3] >>> 0)
  );
}

function isIpInCidr(ip: string, cidr: string): boolean {
  const [rangeIp, prefixRaw] = cidr.split("/");
  const prefix = Number(prefixRaw);

  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }

  const ipNumber = ipv4ToNumber(ip);
  const rangeNumber = ipv4ToNumber(rangeIp);

  if (ipNumber === null || rangeNumber === null) {
    return false;
  }

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;

  return (ipNumber & mask) === (rangeNumber & mask);
}

export function getClientIp(request: Request): string {
  const forwardedFor = request.headers.get("x-forwarded-for");

  if (forwardedFor) {
    const firstIp = forwardedFor.split(",")[0]?.trim();
    if (firstIp) {
      return normalizeIp(firstIp);
    }
  }

  const realIp = request.headers.get("x-real-ip");

  if (realIp) {
    return normalizeIp(realIp);
  }

  return "127.0.0.1";
}

export function isAllowedIp(clientIp: string, allowedIps: string[]): boolean {
  const normalizedClientIp = normalizeIp(clientIp);

  return allowedIps.some((allowedIp) => {
    const normalizedAllowedIp = normalizeIp(allowedIp);

    if (normalizedAllowedIp.includes("/")) {
      return isIpInCidr(normalizedClientIp, normalizedAllowedIp);
    }

    return normalizedClientIp === normalizedAllowedIp;
  });
}
