import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireIngestBearer } from "@/lib/ingestAuth";
import { resolveOwnerId } from "@/lib/ingestOwner";

function toIntId(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// JSON 페이로드를 그대로 보존해 DB에 저장한다.
// 값이 없거나(undefined/null) 직렬화 불가능하면 null 을 반환해 컬럼을 비워둔다.
function toJsonString(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
}

// solution_type 은 현재 "k8s" / "node"(예전 이름 "ssh") 두 종류만 확정되어 있지만 추후 확장 가능 — enum 으로 묶지 않고
// 문자열 그대로 저장한다. trim 후 빈 문자열이면 null.
function toSolutionType(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

export async function POST(req: NextRequest) {
  // n8n 등 자동화 시스템이 보내는 인입 — 사용자 세션과 분리된 총괄 bearer 로 인증.
  const denied = requireIngestBearer(req);
  if (denied) return denied;

  try {
    const body = await req.json();

    if (!body || !body.plan || !body.alert) {
      return NextResponse.json(
        { error: "Missing required field: plan or alert" },
        { status: 400 },
      );
    }

    const {
      plan,
      alert: alertData,
      alert_summary: alertSummaryRaw,
      solution_summary: solutionSummaryRaw,
      solution_type: solutionTypeRaw,
      tool_calls: toolCallsRaw,
    } = body as {
      plan: unknown;
      alert: {
        id?: unknown;
        name?: unknown;
        severity?: unknown;
        instance?: unknown;
        summary?: unknown;
        labels?: unknown;
        annotations?: unknown;
        fingerprint?: unknown;
      };
      alert_summary?: unknown;
      solution_summary?: unknown;
      solution_type?: unknown;
      tool_calls?: unknown;
    };

    const alertSummary = toJsonString(alertSummaryRaw);
    const solutionSummary = toJsonString(solutionSummaryRaw);
    const solutionType = toSolutionType(solutionTypeRaw);
    // ReAct 도구 사용 내역 — n8n 이 ReAct 경로에서만 보낸다. 없으면 null(과거 단발 경로 호환).
    const toolCalls = toJsonString(toolCallsRaw);
    // Alertmanager fingerprint — firing 시 받은 값이 그대로 echo 되어 온다고 가정.
    // 비어 있을 수도 있으므로 nullable.
    const fingerprint =
      typeof alertData?.fingerprint === "string" && alertData.fingerprint.trim().length > 0
        ? alertData.fingerprint.trim()
        : null;

    const incomingAlertId = toIntId(alertData?.id);

    // 소유 계정 — 알람 external_labels 의 account(고객사 WMS User.id)로 정한다. 없거나 미존재면 null.
    const ownerId = await resolveOwnerId(alertData?.labels);

    // alert.id 가 정수면 그 alert 에 AlertLog 만 append. null/없으면 새 alert 생성.
    // body.feedback 은 무시한다 — 거절 피드백은 거절 시 action route 가 직전 plan log 에
    // 직접 채우는 값이고, n8n 이 다음 plan 요청에 같이 echo 해도 새 log 에 따라가서는 안 된다.
    //
    // n8n 워크플로가 alert.id 를 채우지 않고 보낼 수도 있으므로 fingerprint 로 fallback:
    // 같은 fingerprint 의 active(unseen/regenerating/in_progress/done) alert 가 있으면 그쪽에 append.
    // resolved 만 history 로 보고 제외 → 같은 알람이 resolved 후 재발한 경우에만 새 alert 가 만들어진다.
    // done 은 "조치 완료, 해제 신호 대기"라 종결이 아니므로, 그 상태에서 재-firing 이 와도
    // 새 row 를 만들지 않고 기존 row 에 append 한다(아래 update 에서 status 가 unseen 으로 reset).
    let targetAlertId: number | null = incomingAlertId;
    if (targetAlertId === null && fingerprint) {
      const activeByFp = await prisma.alert.findFirst({
        where: {
          fingerprint,
          status: { not: "resolved" },
        },
        select: { id: true },
        orderBy: { createdAt: "desc" },
      });
      if (activeByFp) {
        targetAlertId = activeByFp.id;
      }
    }

    if (targetAlertId !== null) {
      const exists = await prisma.alert.findUnique({
        where: { id: targetAlertId },
        select: { id: true },
      });
      if (!exists) {
        return NextResponse.json(
          { error: `Alert ${targetAlertId} not found` },
          { status: 404 },
        );
      }

      const resolvedAlertId = targetAlertId;
      const newLog = await prisma.$transaction(async (tx) => {
        const created = await tx.alertLog.create({
          data: {
            alertId: resolvedAlertId,
            feedback: null,
            plan: JSON.stringify(plan),
            solutionSummary,
            solutionType,
            toolCalls,
            isApprove: null,
          },
        });
        // 새 plan이 도착했으므로 다시 검토 대상으로 되돌린다.
        // alert_summary / fingerprint 가 함께 도착했다면 같은 트랜잭션에서 갱신한다 — 비어 있으면 기존 값 유지.
        await tx.alert.update({
          where: { id: resolvedAlertId },
          data: {
            status: "unseen",
            ...(alertSummary ? { alertSummary } : {}),
            ...(fingerprint ? { fingerprint } : {}),
            // 같은 fingerprint = 같은 소스 = 같은 account. account 라벨이 도착했다면 ownerId 를 채운다
            // (과거 미태그 알람의 backfill 겸 동일 값 재확정).
            ...(ownerId ? { ownerId } : {}),
          },
        });
        return created;
      });

      return NextResponse.json({
        message: "Plan appended to existing alert.",
        alert_id: resolvedAlertId,
        log_id: newLog.id,
        status: "unseen",
      });
    }

    // 새 alert 생성. partial unique 인덱스(alerts_fingerprint_active_unique) 와 race 가 날 수 있으므로
    // P2002 가 떨어지면 한 번만 fingerprint 로 재조회해서 append 경로로 회수한다.
    let newAlertId: number;
    try {
      const newAlert = await prisma.alert.create({
        data: {
          name: String(alertData.name ?? ""),
          severity: String(alertData.severity ?? ""),
          instance: String(alertData.instance ?? ""),
          summary: String(alertData.summary ?? ""),
          labels: JSON.stringify(alertData.labels || {}),
          annotations: JSON.stringify(alertData.annotations || {}),
          alertSummary,
          fingerprint,
          ownerId,
          status: "unseen",
        },
      });
      newAlertId = newAlert.id;
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002" &&
        fingerprint
      ) {
        const active = await prisma.alert.findFirst({
          where: {
            fingerprint,
            status: { not: "resolved" },
          },
          select: { id: true },
          orderBy: { createdAt: "desc" },
        });
        if (!active) {
          // partial unique 가 잡았는데 active row 가 안 보이는 건 race 가 매우 좁은 창에서 끝났거나
          // 다른 unique 충돌(예: 향후 추가될 컬럼)이라는 뜻 — 그대로 에러로 올린다.
          throw e;
        }
        newAlertId = active.id;
      } else {
        throw e;
      }
    }

    const newLog = await prisma.alertLog.create({
      data: {
        alertId: newAlertId,
        feedback: null,
        plan: JSON.stringify(plan),
        solutionSummary,
        solutionType,
        toolCalls,
        isApprove: null,
      },
    });

    return NextResponse.json({
      message: "Plan stored successfully.",
      alert_id: newAlertId,
      log_id: newLog.id,
      status: "unseen",
    });
  } catch (error) {
    console.error("Error storing alert plan:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
