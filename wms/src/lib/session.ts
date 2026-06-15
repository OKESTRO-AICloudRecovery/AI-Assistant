import { headers } from "next/headers";
import crypto from "crypto";

const ONE_DAY = 60 * 60 * 24;

// HMAC 서명용 비밀키. 절대 코드/저장소에 박지 않는다.
// .env 에 반드시 32바이트 이상 고엔트로피 값을 넣어야 한다 (예: `openssl rand -hex 32`).
//
// 모듈 로드 시점에 검증하면 `next build` 의 "Collect page data" 단계가 빌드 머신의 환경변수에 의존하게 된다.
// 이를 피하려고 lazy + 1회 캐싱 — 실제로 토큰을 만들거나 검증할 때 (= 인증 요청 시) 처음 호출되며,
// 누락된 채로 컨테이너가 떴다면 그 시점에 throw → 응답 500 + 로그에 명확히 남는다.
let cachedAuthSecret: string | null = null;
function getAuthSecret(): string {
  if (cachedAuthSecret) return cachedAuthSecret;
  const v = process.env.AUTH_SECRET;
  if (!v || v.length < 32) {
    throw new Error(
      "AUTH_SECRET environment variable is not set (or too short). " +
        "Generate one with `openssl rand -hex 32` and put it in .env.",
    );
  }
  cachedAuthSecret = v;
  return cachedAuthSecret;
}

export type Session = { userId: string; userName: string } | null;

function base64UrlEncode(value: string | Buffer) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(value: string) {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function signPayload(payload: string) {
  return base64UrlEncode(
    crypto.createHmac("sha256", getAuthSecret()).update(payload).digest(),
  );
}

function createAuthToken(userId: string, userName: string) {
  const now = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    sub: userId,
    name: userName,
    iat: now,
    exp: now + ONE_DAY,
  });
  const encoded = base64UrlEncode(payload);
  return `${encoded}.${signPayload(encoded)}`;
}

function verifyAuthToken(token: string): Session {
  const [payloadB64, signature] = token.split(".");
  if (!payloadB64 || !signature) return null;
  if (signPayload(payloadB64) !== signature) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(base64UrlDecode(payloadB64).toString("utf8"));
  } catch {
    return null;
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof (payload as any).sub !== "string" ||
    typeof (payload as any).name !== "string" ||
    typeof (payload as any).exp !== "number"
  ) {
    return null;
  }

  if ((payload as any).exp < Math.floor(Date.now() / 1000)) return null;

  return {
    userId: (payload as any).sub,
    userName: (payload as any).name,
  };
}

async function getRequestToken(): Promise<string | null> {
  const h = await headers();
  // 클라이언트 fetch/RSC 요청은 Authorization 헤더로 토큰을 싣는다.
  const auth = h.get("authorization") ?? "";
  const [scheme, token] = auth.split(" ");
  if (scheme.toLowerCase() === "bearer" && token) return token.trim();
  // 하드 로드(새로고침)는 Authorization 헤더가 없으므로 쿠키에서 읽는다.
  const cookie = h.get("cookie") ?? "";
  const m = cookie.match(/(?:^|;\s*)wms_auth_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

export async function getSession(): Promise<Session> {
  const token = await getRequestToken();
  if (!token) return null;
  return verifyAuthToken(token);
}

export async function setSession(userId: string, userName: string) {
  return createAuthToken(userId, userName);
}

export async function clearSession() {
  // 쿠키 기반 세션이 제거되어 더 이상 클리어할 항목이 없습니다.
}
