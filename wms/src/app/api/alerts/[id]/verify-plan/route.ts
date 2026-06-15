import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { isAlertVisibleToOwner } from "@/lib/alertVisibility";

// n8n VerifyWebhook 으로 alert + 최신 plan 을 보내고, VerifyResultParser 가 돌려준
// { verdict, score, short_comment, reason, ... } JSON을 그대로 클라이언트에 전달한다.
// 결과는 DB에 저장하지 않는다.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { id: idStr } = await params;
  const id = Number(idStr);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: "invalid_id" }, { status: 400 });
  }

  // 옵셔널: 특정 plan log 검증 (없으면 최신 plan).
  let logId: number | null = null;
  try {
    const body = await req.json();
    if (body && typeof body === "object" && typeof body.log_id === "number") {
      logId = body.log_id;
    }
  } catch {
    // body 가 비어있거나 JSON 이 아니면 무시 — 최신 plan 사용.
  }

  const alert = await prisma.alert.findUnique({
    where: { id },
    include: {
      logs: {
        where: { plan: { not: null } },
        orderBy: { createdAt: "desc" },
      },
    },
  });

  if (!alert || alert.logs.length === 0) {
    return NextResponse.json({
      verdict: "uncertain",
      short_comment: "No plan to verify.",
    });
  }
  // 남의 계정 소유 알람은 직접 호출로도 검증할 수 없게 막는다 (표시 정책과 동일).
  if (!(await isAlertVisibleToOwner(alert, session.userId))) {
    return NextResponse.json({ error: "alert_not_found" }, { status: 404 });
  }

  const target =
    logId != null && Number.isFinite(logId)
      ? alert.logs.find((l) => l.id === logId)
      : alert.logs[0];

  if (!target) {
    return NextResponse.json({ error: "log_not_found" }, { status: 404 });
  }

  const webhookUrl = process.env.WMS_VERIFY_WEBHOOK_URL;
  if (!webhookUrl) {
    return NextResponse.json(
      { error: "WMS_VERIFY_WEBHOOK_URL not configured" },
      { status: 500 },
    );
  }

  const latestPlan = safeJson(target.plan);
  const alertPayload = {
    id: alert.id,
    name: alert.name,
    severity: alert.severity,
    instance: alert.instance,
    summary: alert.summary,
    labels: safeJson(alert.labels) ?? {},
    annotations: safeJson(alert.annotations) ?? {},
  };

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alert: alertPayload, plan: latestPlan }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const raw = await res.json();
    // n8n Webhook 응답은 단일 객체 또는 배열일 수 있다.
    const r = (Array.isArray(raw) ? raw[0] : raw) ?? {};

    const normalized = {
      verdict: typeof r.verdict === "string" ? r.verdict : "uncertain",
      score: typeof r.score === "number" ? r.score : null,
      short_comment: typeof r.short_comment === "string" ? r.short_comment : "",
      reason: typeof r.reason === "string" ? r.reason : "",
    };

    // 한 해결책에 대해 검증 결과 1건만 보관 — 매 호출마다 verify_result 컬럼을 덮어쓴다.
    // 실패해도 사용자에게는 결과를 그대로 돌려준다 (DB 저장 실패는 로그만).
    try {
      await prisma.alertLog.update({
        where: { id: target.id },
        data: {
          verifyResult: JSON.stringify(normalized),
          verifiedAt: new Date(),
        },
      });
    } catch (dbErr) {
      console.error("verify-plan db save failed", dbErr);
    }

    return NextResponse.json(normalized);
  } catch (e) {
    console.error("verify-plan webhook failed", e);
    return NextResponse.json(
      { error: "verification_failed" },
      { status: 502 },
    );
  }
}

function safeJson(s: string | null) {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
