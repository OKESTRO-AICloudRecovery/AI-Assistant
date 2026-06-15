import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";

// Laravel auth.wms 미들웨어 동작과 동일: 세션 토큰이 없으면 /login 으로 보낸다.
// 보호 대상: / , /alerts, /alerts/*  (단, /login, /logout, /api 는 자체 체크 또는 공개)

const PUBLIC_PATHS = [
  "/login",
  "/logout",
  "/api",
  "/_next",
  "/favicon.ico",
  // 정적 부트스트랩 스크립트 — 로그인 전에도 head 에서 동기 로드되어야 한다.
  "/theme-init.js",
];
// HMAC 서명용 비밀키 — 코드/저장소에 폴백을 두면 공개 시 누구나 위조 토큰을 만들 수 있다.
// .env 에 32바이트 이상 고엔트로피 값을 반드시 설정.
//
// `next build` 의 "Collect page data" 단계에서 모듈이 평가되므로 모듈 로드 시점 throw 는 피하고,
// 실제 토큰 검증 시점(= proxy 가 보호된 경로를 처음 처리할 때)에 lazy 로 검증한다.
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

function base64UrlDecode(value: string) {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function base64UrlEncode(value: Buffer) {
  return value
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function signPayload(payload: string) {
  return base64UrlEncode(
    crypto.createHmac("sha256", getAuthSecret()).update(payload).digest(),
  );
}

function verifyAuthToken(token: string) {
  const [payloadB64, signature] = token.split(".");
  if (!payloadB64 || !signature) return false;
  if (signPayload(payloadB64) !== signature) return false;

  try {
    const payload = JSON.parse(base64UrlDecode(payloadB64).toString("utf8"));
    return (
      payload &&
      typeof payload === "object" &&
      typeof payload.sub === "string" &&
      typeof payload.name === "string" &&
      typeof payload.exp === "number" &&
      payload.exp >= Math.floor(Date.now() / 1000)
    );
  } catch {
    return false;
  }
}

function getBearerToken(req: NextRequest) {
  const auth = req.headers.get("authorization") ?? "";
  const [scheme, token] = auth.split(" ");
  if (scheme.toLowerCase() !== "bearer" || !token) return null;
  return token.trim();
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  // 클라이언트 fetch/네비게이션은 Authorization 헤더를, 하드 로드(새로고침)는
  // 헤더가 없으므로 쿠키를 본다. 둘 중 하나라도 유효하면 통과.
  const token =
    getBearerToken(req) ?? req.cookies.get("wms_auth_token")?.value ?? null;
  if (!token || !verifyAuthToken(token)) {
    const original = pathname + (req.nextUrl.search || "");
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    // 새로고침(하드 로드)으로 들어온 경우, 토큰을 되찾은 뒤 원래 페이지로 돌아올 수 있도록
    // next 로 보존한다. 홈/로그인은 기본 목적지라 보존하지 않는다.
    if (pathname !== "/" && pathname !== "/login") {
      url.searchParams.set("next", original);
    }
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next|favicon.ico|api).*)"],
};
