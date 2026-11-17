import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { isAlertVisibleToOwner } from "@/lib/alertVisibility";
import { approvalSteps, clusterOf, signApproval } from "@/lib/approval";

// 원본 AlertController@action의 동작을 그대로 옮긴다.
// - approved/rejected 검증
// - rejected 인데 feedback 비어있으면 에러
// - 최신 plan log의 is_approve / feedback 갱신
// - approved 면 alert.status = 'in_progress'
// - 환경 변수 WMS_APPROVAL_WEBHOOK_URL로 POST (5초 타임아웃)
//
// 응답은 항상 JSON. 클라이언트(ActionForm)가 받아서 직접 navigate 한다.
// (Docker/k3s 환경에서 NextResponse.redirect의 host가 컨테이너 내부 주소로
// 잡혀 fetch follow 시 ERR_CONNECTION_REFUSED 가 발생하던 문제 회피.)
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }

  const { id: idStr } = await params;
  const id = Number(idStr);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: "invalid_id" }, { status: 400 });
  }

  const form = await req.formData();
  const decision = String(form.get("decision") ?? "");
  const feedback = String(form.get("feedback") ?? "").trim();
  // 옵셔널: 특정 plan log 에 대해 액션 실행. 없으면 최신 plan log (기존 호환).
  const logIdRaw = form.get("log_id");
  const logId = logIdRaw == null ? null : Number(logIdRaw);

  if (decision !== "approved" && decision !== "rejected") {
    return NextResponse.json({ error: "invalid_decision" }, { status: 400 });
  }
  if (decision === "rejected" && !feedback) {
    return NextResponse.json(
      { error: "feedback_required" },
      { status: 400 },
    );
  }

  const alert = await prisma.alert.findUnique({
    where: { id },
    include: { logs: { orderBy: { createdAt: "desc" } } },
  });
  if (!alert) {
    return NextResponse.json({ error: "alert_not_found" }, { status: 404 });
  }
  // 남의 계정 소유 알람은 승인/거절할 수 없게 막는다 (표시 정책과 동일).
  if (!(await isAlertVisibleToOwner(alert, session.userId))) {
    return NextResponse.json({ error: "alert_not_found" }, { status: 404 });
  }

  // 대상 log: log_id 가 명시되면 그것을, 아니면 최신 plan log.
  // 명시된 id 가 이 alert 의 logs 에 속하지 않으면 not_found.
  const latestPlanLog =
    logId != null && Number.isFinite(logId)
      ? alert.logs.find((l) => l.id === logId && l.plan) ?? null
      : alert.logs.find((l) => l.plan) ?? null;

  if (logId != null && Number.isFinite(logId) && !latestPlanLog) {
    return NextResponse.json({ error: "log_not_found" }, { status: 404 });
  }

  let updatedLog = latestPlanLog;

  try {
    await prisma.$transaction(async (tx) => {
      if (latestPlanLog) {
        updatedLog = await tx.alertLog.update({
          where: { id: latestPlanLog.id },
          data: {
            isApprove: decision === "approved",
            feedback: decision === "rejected" ? feedback : latestPlanLog.feedback,
          },
        });
      }

      if (decision === "approved") {
        await tx.alert.update({
          where: { id: alert.id },
          data: { status: "in_progress" },
        });
      } else {
        // 거절: n8n이 새 plan을 만들어 다시 /api/alerts/plan 으로 보낼 때까지 재생성 상태.
        await tx.alert.update({
          where: { id: alert.id },
          data: { status: "regenerating" },
        });
      }
    });

    const callbackUrl = process.env.WMS_APPROVAL_WEBHOOK_URL;
    if (callbackUrl) {
      const url = callbackUrl;
      const planData = updatedLog?.plan ? safeJson(updatedLog.plan) : null;
      // AI가 plan을 만든 시점엔 DB 저장 전이라 plan.alert.id 가 null이다.
      // WMS가 webhook으로 다시 내보낼 때는 DB에 저장된 실제 id로 덮어써서 전달한다.
      if (
        planData &&
        typeof planData === "object" &&
        planData.alert &&
        typeof planData.alert === "object"
      ) {
        planData.alert.id = alert.id;
      }
      const decisionUtc = (updatedLog?.updatedAt ?? new Date()).toISOString();

      const buildAlertmanagerPayload = () => {
        const labels = safeJson(alert.labels) ?? {};
        const annotations = safeJson(alert.annotations) ?? {};
        const status = decision === "approved" ? "resolved" : "firing";

        return {
          receiver: "n8n-webhook",
          status,
          alerts: [
            {
              status,
              labels,
              annotations,
              startsAt: new Date().toISOString(),
              endsAt: decision === "approved" ? decisionUtc : null,
              generatorURL: "",
              // 알람에 저장된 실제 Alertmanager fingerprint 를 그대로 다시 실어 보낸다.
              // (n8n 재생성 흐름이 이 값으로 WMS 의 같은 알람을 fingerprint 로도 매칭할 수 있게 한다.
              //  과거엔 `${alert.id}`(row id)를 넣어 원본 fingerprint 와 불일치 → 중복 알람이 생겼다.)
              fingerprint: alert.fingerprint ?? "",
            },
          ],
          groupLabels: {
            alertname: alert.name,
            instance: alert.instance,
          },
          commonLabels: labels,
          commonAnnotations: annotations,
          externalURL: "",
          version: "4",
          // groupKey 는 일부러 싣지 않는다.
          //  - n8n(ReActRecreateInit / Resolved)은 groupKey 가 있으면 grp:cyrb53(groupKey) 로
          //    fingerprint 를 "재계산"한다. 여기서 `${alert.id}/...` 같은 합성 groupKey 를 주면
          //    최초 firing 이 저장한 원본 grp(실제 Alertmanager groupKey 해시)를 덮어써,
          //    resolved 가 원본 grp 로 조회할 때 못 찾고(중복 row 까지) 문제가 생긴다.
          //  - groupKey 를 빼면 n8n 은 아래 alerts[0].fingerprint(원본 그대로 echo)로 fallback →
          //    firing/resolved/재전송이 모두 동일한 원본 식별자를 유지한다.
          //    (firing/resolved 는 Alertmanager 실제 groupKey 로 dedup 되므로 그 동작은 그대로다.)
          truncatedAlerts: 0,
        };
      };

      const payloadObject = {
        headers: {
          host: new URL(req.url).host,
          "user-agent": "WMS/1.0",
          "content-type": "application/json",
        },
        params: {},
        query: {},
        body: buildAlertmanagerPayload(),
        webhookUrl: callbackUrl,
        executionMode: "production",
        decision: decision === "approved" ? "approved" : "rejected",
        // n8n이 재계획을 보낼 때 /api/alerts/plan 에 alert_id로 echo 하기 위함.
        alertId: alert.id,
        alertLogId: decision === "approved" ? updatedLog?.id ?? null : undefined,
        approvedBy: decision === "approved" ? session.userId : undefined,
        rejectedBy: decision === "rejected" ? session.userId : undefined,
        feedback: feedback || null,
        approvedAt: decision === "approved" ? decisionUtc : undefined,
        rejectedAt: decision === "rejected" ? decisionUtc : undefined,
        plan: planData,
        // 승인 토큰 — 이 해결책의 단계만 실행하도록 WMS 가 서명 (서명 키가 없으면 생략).
        // n8n 이 SAM 요청에 그대로 싣고, SAM · node-action-agent 가 확인한다.
        approval:
          decision === "approved" && planData
            ? signApproval({
                kind: "execute",
                alertId: alert.id,
                alertLogId: updatedLog?.id ?? null,
                cluster: clusterOf(alert.labels),
                steps: approvalSteps(planData),
              }) ?? undefined
            : undefined,
      };

      const payload = [payloadObject];
      // Fire-and-forget. n8n 측에서 새 plan을 만들어 /api/alerts/plan 으로 POST 하면
      // 그때 alert.status가 unseen으로 reset된다. 사용자는 그 동안 alerts 목록에서
      // "해결책 재생성 중" 상태로 추적 가능.
      void fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).catch((err) => {
        console.error("approval webhook failed", err);
      });
    }
  } catch (e) {
    console.error("alerts.action failed", e);
    return NextResponse.json(
      { error: "db_failed" },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}

function safeJson(s: string | null) {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
