import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { extractCleanRollback } from "@/lib/rollback";
import { isAlertVisibleToOwner } from "@/lib/alertVisibility";
import { approvalSteps, clusterOf, signApproval } from "@/lib/approval";

// 사용자가 done/resolved 알람의 한 plan log 에 대해 "롤백" 버튼을 누르면 호출되는 엔드포인트.
// 실제 롤백 명령 실행은 SRM(외부 서비스)이 담당 — 여기서는 그 서비스로 POST 전달만 한다.
//
// 정책:
//  - alert.status 가 "done" 또는 "resolved" 가 아니면 거부 (수행 완료/해결 완료 알람만 롤백 가능)
//  - 지정된 alert log 가 해당 alert 에 속해야 하고, isApprove=true 인 (= 실제로 적용된) log 여야 한다
//  - log.plan 의 rollback 배열이 비어 있으면 거부 (롤백할 게 없음)
//  - 외부 서비스에는 alert_id, alert_log_id, rollback 만 전달, Authorization: Bearer <token> 헤더 첨부
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { id: idStr } = await params;
  const alertId = Number(idStr);
  if (!Number.isInteger(alertId)) {
    return NextResponse.json({ error: "invalid_id" }, { status: 400 });
  }

  let logId: number | null = null;
  try {
    const body = await req.json();
    if (body && typeof body === "object" && typeof body.log_id === "number") {
      logId = body.log_id;
    }
  } catch {
    // body 누락 — log_id 없으면 400
  }
  if (logId == null || !Number.isFinite(logId)) {
    return NextResponse.json({ error: "log_id_required" }, { status: 400 });
  }

  const url = process.env.WMS_ROLLBACK_URL;
  const token = process.env.WMS_ROLLBACK_AUTH_BEARER;
  if (!url) {
    return NextResponse.json(
      { error: "WMS_ROLLBACK_URL not configured" },
      { status: 500 },
    );
  }

  const alert = await prisma.alert.findUnique({
    where: { id: alertId },
    select: { id: true, status: true, instance: true, labels: true, ownerId: true },
  });
  if (!alert) {
    return NextResponse.json({ error: "alert_not_found" }, { status: 404 });
  }
  // 남의 계정 소유 알람은 직접 호출로도 건드릴 수 없게 막는다 (표시 정책과 동일).
  if (!(await isAlertVisibleToOwner(alert, session.userId))) {
    return NextResponse.json({ error: "alert_not_found" }, { status: 404 });
  }
  if (alert.status !== "done" && alert.status !== "resolved") {
    // 수행 완료(done) / 해결 완료(resolved) 이외 상태의 알람은 롤백 불가
    return NextResponse.json({ error: "rollback_not_allowed" }, { status: 409 });
  }

  const log = await prisma.alertLog.findUnique({
    where: { id: logId },
    select: {
      id: true,
      alertId: true,
      plan: true,
      isApprove: true,
    },
  });
  if (!log || log.alertId !== alertId) {
    return NextResponse.json({ error: "log_not_found" }, { status: 404 });
  }
  if (log.isApprove !== true) {
    // 실제로 적용된 (수락된) 해결책만 롤백할 수 있다.
    return NextResponse.json({ error: "log_not_approved" }, { status: 409 });
  }
  // 한 plan log 에 대해 롤백은 여러 번 실행할 수 있다 — SRM 실패 후 재시도 또는
  // 일부만 적용된 경우 재실행이 필요할 수 있으므로 횟수 제한 없음.
  // rollbackAppliedAt / rollbackBy / rollbackResult 는 "마지막 실행" 의 기록으로 덮어쓴다.

  const plan = safeJson(log.plan);
  // no-op step (id "none/noop/skip", command 가 ":"/"true"/"exit 0"/주석 등) 은 제거된 형태로 받는다.
  // 결과가 비어있으면 = 의미 있는 rollback 명령이 하나도 없는 plan → 거부.
  const rollback = extractCleanRollback(plan);
  if (rollback.length === 0) {
    return NextResponse.json({ error: "no_rollback_in_plan" }, { status: 409 });
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  // 롤백도 실행이므로 보내는 rollback 단계 그대로 승인 토큰을 서명한다 (서명 키가 없으면 생략).
  const approval = signApproval({
    kind: "rollback",
    alertId,
    alertLogId: log.id,
    cluster: clusterOf(alert.labels),
    steps: approvalSteps({ rollback }, ["rollback"]),
  });

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        alertId,
        alertLogId: log.id,
        rollback,
        ...(approval ? { approval } : {}),
      }),
    });

    // 외부 응답 본문은 형태가 보장되지 않으므로 텍스트로 받아 그대로 클라이언트에 노출 (디버깅 편의).
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      return NextResponse.json(
        { error: "srm_failed", status: res.status, body: text },
        { status: 502 },
      );
    }

    // SRM 이 HTTP 2xx 로 응답해도 본문 안에서 실패를 보고할 수 있다.
    // 예: { result: { overallStatus: "ROLLBACK_FAILED", rollbackResults: [{ status: "FAILED", stderr: ... }] } }
    // 이 경우 성공으로 기록하면 안 됨 — 502 로 돌려주고 DB 에도 안 찍는다.
    const srmResponse = safeMaybeJson(text);
    if (isSrmRollbackFailure(srmResponse)) {
      return NextResponse.json(
        { error: "srm_rollback_failed", result: srmResponse },
        { status: 502 },
      );
    }

    // 성공 시 DB 에 기록 — 실행 시각/사용자/SRM 응답.
    try {
      await prisma.alertLog.update({
        where: { id: log.id },
        data: {
          rollbackAppliedAt: new Date(),
          rollbackBy: session.userId,
          rollbackResult: text || null,
        },
      });
    } catch (dbErr) {
      console.error("rollback db record failed", dbErr);
    }

    return NextResponse.json({ ok: true, srm_response: srmResponse ?? text });
  } catch (e) {
    console.error("rollback forward failed", e);
    return NextResponse.json({ error: "rollback_forward_failed" }, { status: 502 });
  }
}

function safeJson(s: string | null): unknown {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function safeMaybeJson(s: string): unknown {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// SRM 의 2xx 응답 본문이 "실제로는 실패" 를 의미하는지 판정.
// 보수적으로 — "FAIL"/"ERROR" 키워드가 명시적으로 들어간 경우에만 실패로 본다.
// SRM 의 성공 라벨은 케이스가 다양해서 (SUCCESS, ROLLBACK_SUCCEEDED, SUCCEEDED ...)
// 화이트리스트보다 블랙리스트가 안전하다.
//
// 실패 신호:
//   1) result.overallStatus 에 "FAIL" 또는 "ERROR" 가 포함 (예: ROLLBACK_FAILED, FAILED, ERROR)
//   2) result.rollbackResults 의 어떤 step status 가 위 키워드를 포함
function isSrmRollbackFailure(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const r = (parsed as { result?: unknown }).result;
  if (!r || typeof r !== "object") return false;

  const overall = (r as { overallStatus?: unknown }).overallStatus;
  if (looksLikeFailure(overall)) return true;

  const steps = (r as { rollbackResults?: unknown }).rollbackResults;
  if (Array.isArray(steps)) {
    for (const s of steps) {
      if (!s || typeof s !== "object") continue;
      const st = (s as { status?: unknown }).status;
      if (looksLikeFailure(st)) return true;
    }
  }
  return false;
}

function looksLikeFailure(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const up = v.toUpperCase();
  return up.includes("FAIL") || up.includes("ERROR");
}

