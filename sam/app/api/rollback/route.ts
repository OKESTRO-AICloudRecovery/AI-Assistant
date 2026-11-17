import { NextResponse } from "next/server";
import { gateApproval } from "@/lib/approval";
import { verifyRequestAuth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { RollbackRequestSchema } from "@/lib/schema";
import { unwrapSingle } from "@/lib/payload";
import { routeRollback } from "@/lib/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * WMS → SRM 롤백 엔드포인트.
 *
 * 입력: { alertId, alertLogId, rollback: [{ id, command }] }
 *
 * alerts.status 가 done/resolved 일 때만 허용하고,
 * 원래 해결책을 적용했던 executor(ssh→AAM / k8s→k3s 마스터)로 롤백을 위임한다.
 */
export async function POST(request: Request) {
  const auth = verifyRequestAuth(request);

  if (!auth.ok) {
    logger.warn(
      { clientIp: auth.clientIp, status: auth.status },
      auth.message,
    );
    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = RollbackRequestSchema.safeParse(unwrapSingle(body));

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request schema", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const rollbackRequest = parsed.data;

  // 승인 토큰 확인 (APPROVAL_MODE). 롤백도 실행이므로 WMS 가 서명한 rollback 단계와 맞아야 한다.
  const gate = gateApproval("rollback", rollbackRequest.approval, {
    alertId: rollbackRequest.alertId,
    alertLogId: rollbackRequest.alertLogId,
    phases: { rollback: rollbackRequest.rollback },
  });
  if (!gate.allowed) {
    return NextResponse.json(
      { error: "approval rejected", reason: gate.reason },
      { status: 403 },
    );
  }

  try {
    const routed = await routeRollback(rollbackRequest);

    if (!routed.ok) {
      logger.warn(
        {
          alertId: rollbackRequest.alertId,
          alertLogId: rollbackRequest.alertLogId,
          status: routed.status,
        },
        routed.message,
      );
      return NextResponse.json(
        { error: routed.message },
        { status: routed.status },
      );
    }

    const { outcome } = routed;

    return NextResponse.json(
      {
        routedTo: outcome.solutionType,
        target: outcome.target,
        result: {
          overallStatus: outcome.overallStatus,
          rollbackResults: outcome.rollbackResults,
        },
      },
      { status: outcome.overallStatus === "ROLLBACK_SUCCEEDED" ? 200 : 207 },
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        alertId: rollbackRequest.alertId,
        alertLogId: rollbackRequest.alertLogId,
      },
      "SAM rollback failed",
    );

    return NextResponse.json(
      {
        error: "SAM rollback failed",
        message: "internal error",
      },
      { status: 502 },
    );
  }
}
