import crypto from "crypto";
import { NextResponse } from "next/server";

// n8n (또는 다른 자동화) 가 알람을 WMS 로 인입할 때 사용하는 "총괄" bearer 토큰.
//
// 사용자 세션 토큰(HMAC-SHA256 서명, 만료 24h)과 완전히 분리된 검증 경로다.
//   - 인입 라우트: /api/alerts/plan, /api/alerts/resolved
//   - 두 라우트에서 본 함수만 호출하므로 사용자 토큰을 들고 와도 통과되지 않는다 (단순 문자열 비교 실패).
//   - 반대로 인입 토큰을 들고 사용자 라우트(예: /api/nodes/*)를 호출하면 그쪽은 getSession() 의
//     HMAC 검증을 통과하지 못해 401.
//
// 정책:
//   - WMS_INGEST_BEARER 미설정 → 503 (인입 비활성). "이상한 알람을 못 넣게 하기 위한" 게이트이므로
//     설정 누락이 곧 "잘못된 알람도 통과" 가 되면 안 된다.
//   - 토큰 비교는 timingSafeEqual 로 상수 시간 비교.

function getIngestBearer(): string | null {
  const v = process.env.WMS_INGEST_BEARER;
  if (!v) return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function extractBearer(req: Request): string | null {
  const auth = req.headers.get("authorization") ?? "";
  const [scheme, rest] = auth.split(" ");
  if (scheme.toLowerCase() !== "bearer" || !rest) return null;
  const t = rest.trim();
  return t.length > 0 ? t : null;
}

function safeEqual(a: string, b: string): boolean {
  // 길이가 다르면 timingSafeEqual 이 throw 하므로 먼저 0 패딩으로 동일 길이를 맞춘다.
  // (길이 자체는 부수 채널이 될 수 있지만 토큰 길이는 일반적으로 secret 가 아니라 자유롭게 정한 길이라 무시.)
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// 인입 라우트의 첫 줄에서 호출한다.
//   const denied = requireIngestBearer(req);
//   if (denied) return denied;
//
// 성공 시 null 을 반환하고, 거부 시 미리 작성된 NextResponse 를 반환한다.
export function requireIngestBearer(req: Request): NextResponse | null {
  const expected = getIngestBearer();
  if (!expected) {
    // 운영자가 WMS_INGEST_BEARER 를 설정하지 않은 상태 — 인입 자체를 막는다.
    return NextResponse.json(
      { error: "ingest_disabled", detail: "WMS_INGEST_BEARER is not configured" },
      { status: 503 },
    );
  }
  const got = extractBearer(req);
  if (!got || !safeEqual(got, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}
