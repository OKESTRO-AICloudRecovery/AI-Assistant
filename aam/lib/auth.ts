import { config } from "./config";
import { getClientIp, isAllowedIp } from "./ip";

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

  if (authorization !== expected) {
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
