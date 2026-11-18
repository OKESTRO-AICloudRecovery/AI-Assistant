import { NextResponse } from "next/server";
import { gateApproval } from "@/lib/approval";
import { verifyRequestAuth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { RoutingRequestSchema } from "@/lib/schema";
import { unwrapSingle } from "@/lib/payload";
import { routeSolution } from "@/lib/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * n8n → SAM 해결책 라우팅 엔드포인트.
 * solutionType 에 따라 node(노드 조치 에이전트) / k8s(apiserver 에 kubectl) 실행기로 위임한다.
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

  const parsed = RoutingRequestSchema.safeParse(unwrapSingle(body));

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request schema", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const routingRequest = parsed.data;

  // 승인 토큰 확인 (APPROVAL_MODE). 실행 전에 해결책의 모든 단계를 한 번에 본다.
  const gate = gateApproval("execute", routingRequest.approval, {
    alertId: routingRequest.alertId,
    alertLogId: routingRequest.alertLogId,
    phases: {
      prechecks: routingRequest.plan.prechecks,
      actions: routingRequest.plan.actions,
      rollback: routingRequest.plan.rollback,
    },
  });
  if (!gate.allowed) {
    return NextResponse.json(
      { error: "approval rejected", reason: gate.reason },
      { status: 403 },
    );
  }

  try {
    const outcome = await routeSolution(routingRequest);

    return NextResponse.json(
      {
        routedTo: outcome.solutionType,
        target: outcome.target,
        result: {
          overallStatus: outcome.overallStatus,
          precheckResults: outcome.precheckResults,
          actionResults: outcome.actionResults,
          rollbackResults: outcome.rollbackResults,
        },
      },
      { status: outcome.overallStatus === "SUCCESS" ? 200 : 207 },
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        alertId: routingRequest.alertId,
        solutionType: routingRequest.solutionType,
      },
      "SAM routing failed",
    );

    return NextResponse.json(
      {
        error: "SAM routing failed",
        message: "internal error",
      },
      { status: 502 },
    );
  }
}
