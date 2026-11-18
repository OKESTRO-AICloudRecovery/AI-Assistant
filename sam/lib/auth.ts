import crypto from "crypto";
import { config } from "./config";
import { getClientIp, isAllowedIp } from "./ip";

/**
 * SAM 인바운드 인증: n8n / WMS 가 호출한다.
 * IP 허용목록 + Bearer 토큰을 검증한다.
 */
export function verifyRequestAuth(request: Request):
  | {
      ok: true;
      clientIp: string;
    }
  | {
      ok: false;
      status: number;
      message: string;
      clientIp: string;
    } {
  const clientIp = getClientIp(request);

  if (!isAllowedIp(clientIp, config.auth.allowedIps)) {
    return {
      ok: false,
      status: 403,
      message: `IP is not allowed: ${clientIp}`,
      clientIp,
    };
  }

  const authorization = request.headers.get("authorization") || "";
  const expected = `Bearer ${config.auth.bearerToken}`;

  const authBuf = Buffer.from(authorization.padEnd(expected.length));
  const expBuf = Buffer.from(expected.padEnd(authorization.length));
  const tokenValid =
    authBuf.length === expBuf.length &&
    crypto.timingSafeEqual(authBuf, expBuf);

  if (!tokenValid) {
    return {
      ok: false,
      status: 401,
      message: "Invalid bearer token",
      clientIp,
    };
  }

  return {
    ok: true,
    clientIp,
  };
}
