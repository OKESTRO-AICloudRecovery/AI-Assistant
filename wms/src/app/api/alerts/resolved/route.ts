import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireIngestBearer } from "@/lib/ingestAuth";

// Alertmanager 가 알람을 resolved 처리하면 n8n 이 분기해서 이 엔드포인트로 forward 한다.
//
// 받아들이는 입력은 Alertmanager 본 페이로드와 동일한 모양이라고 가정 — 단, n8n 의 HTTP 노드
// 설정에 따라 다음 중 어떤 형태로도 올 수 있어서 모두 허용한다:
//   1. { receiver, status, alerts: [...] }                   ── 그대로
//   2. { body: { receiver, status, alerts: [...] } }         ── n8n wrapper
//   3. [ { body: { ... } } ]                                 ── n8n 의 trigger payload 배열
//
// status === "resolved" 인 alerts 만 처리하고, 각각의 fingerprint 로 DB 의 alerts.fingerprint
// 와 매칭해 status="resolved" 로 갱신한다. fingerprint 가 매칭되지 않는 항목은 not_found 에
// 담아 응답한다 (n8n 측에서 로깅할 수 있도록).
//
// 인증: 인입용 총괄 bearer (WMS_INGEST_BEARER) 만 통과. 사용자 세션 토큰과는 별개 경로.
export async function POST(req: NextRequest) {
  const denied = requireIngestBearer(req);
  if (denied) return denied;

  try {
    const raw = await req.json();
    const root = unwrap(raw);

    if (!root || typeof root !== "object") {
      return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
    }

    const alerts = extractAlerts(root);
    if (alerts.length === 0) {
      return NextResponse.json({ updated: [], not_found: [] });
    }

    const resolvedFingerprints = alerts
      .filter((a) => a && a.status === "resolved" && typeof a.fingerprint === "string")
      .map((a) => (a.fingerprint as string).trim())
      .filter((fp) => fp.length > 0);

    if (resolvedFingerprints.length === 0) {
      return NextResponse.json({ updated: [], not_found: [] });
    }

    // 중복 제거
    const unique = Array.from(new Set(resolvedFingerprints));

    // 같은 fingerprint 의 alert row 는 incident 별로 여러 개 history 가 남을 수 있다 (partial unique 정책).
    // 그 중 아직 resolved 가 아닌 row (unseen / regenerating / in_progress / done) 를 resolved 로 마킹한다.
    //   - done 은 "조치 완료, 아직 Alertmanager 해제 신호 미수신" 상태이므로 이번 해제 신호로 닫혀야 한다.
    //   - 이미 resolved 인 row 는 과거 incident 의 history 이므로 건드리지 않는다.
    const matches = await prisma.alert.findMany({
      where: {
        fingerprint: { in: unique },
        status: { not: "resolved" },
      },
      select: { id: true, fingerprint: true, status: true },
    });

    const matchedFingerprints = new Set(matches.map((m) => m.fingerprint));
    const notFound = unique.filter((fp) => !matchedFingerprints.has(fp));

    // 직전 status 가 done 이면 "사용자가 적용한 해결책 덕분" → manual,
    // 그 외(unseen / regenerating / in_progress)면 "알람이 알아서 해소" → auto.
    // updateMany 로는 컬럼별 분기 갱신이 안 돼서 두 그룹으로 나눠 호출한다.
    const manualIds = matches.filter((m) => m.status === "done").map((m) => m.id);
    const autoIds = matches.filter((m) => m.status !== "done").map((m) => m.id);

    if (manualIds.length > 0) {
      await prisma.alert.updateMany({
        where: { id: { in: manualIds } },
        data: { status: "resolved", resolutionType: "manual" },
      });
    }
    if (autoIds.length > 0) {
      await prisma.alert.updateMany({
        where: { id: { in: autoIds } },
        data: { status: "resolved", resolutionType: "auto" },
      });
    }

    return NextResponse.json({
      updated: matches.map((m) => ({
        id: m.id,
        fingerprint: m.fingerprint,
        resolutionType: m.status === "done" ? "manual" : "auto",
      })),
      not_found: notFound,
    });
  } catch (e) {
    console.error("alerts.resolved failed", e);
    return NextResponse.json({ error: "internal_error" }, { status: 500 });
  }
}

// n8n 이 [{ body: {...} }] 형태로 보내거나 { body: {...} } 또는 본 페이로드 그대로 보내는
// 세 가지 형태를 흡수한다.
function unwrap(v: unknown): Record<string, unknown> | null {
  if (Array.isArray(v)) {
    return unwrap(v[0]);
  }
  if (!v || typeof v !== "object") return null;
  const obj = v as Record<string, unknown>;
  if (obj.body && typeof obj.body === "object") {
    return obj.body as Record<string, unknown>;
  }
  return obj;
}

type AlertmanagerAlert = {
  status?: string;
  fingerprint?: string;
  labels?: Record<string, unknown>;
};

function extractAlerts(root: Record<string, unknown>): AlertmanagerAlert[] {
  const a = root.alerts;
  if (!Array.isArray(a)) return [];
  return a.filter((x): x is AlertmanagerAlert => x !== null && typeof x === "object");
}
