import { NextResponse } from "next/server";
import { verifyRequestAuth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { RoutingRequestSchema } from "@/lib/schema";
import { unwrapSingle } from "@/lib/payload";
import { routeSolution } from "@/lib/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * n8n → SRM 해결책 라우팅 엔드포인트.
 * solution.type 에 따라 ssh(AAM) / k8s(k3s 마스터) 로 위임한다.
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
      "SRM routing failed",
    );

    return NextResponse.json(
      {
        error: "SRM routing failed",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 502 },
    );
  }
}
