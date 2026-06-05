import { NextResponse } from "next/server";
import { verifyRequestAuth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { ExecuteRequestSchema } from "@/lib/schema";
import { executePlan } from "@/lib/actions";
import { saveExecutionResult } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = verifyRequestAuth(request);

  if (!auth.ok) {
    logger.warn(
      {
        clientIp: auth.clientIp,
        status: auth.status,
      },
      auth.message,
    );

    return NextResponse.json(
      {
        error: auth.message,
      },
      {
        status: auth.status,
      },
    );
  }

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      {
        error: "Invalid JSON body",
      },
      {
        status: 400,
      },
    );
  }

  const parsed = ExecuteRequestSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid request schema",
        issues: parsed.error.issues,
      },
      {
        status: 400,
      },
    );
  }

  const executeRequest = parsed.data;

  // AAM은 ssh 타입만 직접 실행한다. k8s 등은 SRM이 k3s 마스터로 라우팅해야 한다.
  if (executeRequest.solutionType !== "ssh") {
    logger.warn(
      {
        alertId: executeRequest.alertId,
        solutionType: executeRequest.solutionType,
      },
      "AAM received non-ssh solution type",
    );

    return NextResponse.json(
      {
        error: `AAM only executes "ssh" solutions; received "${executeRequest.solutionType}". Route "${executeRequest.solutionType}" via SRM instead.`,
      },
      { status: 400 },
    );
  }

  try {
    const result = await executePlan(executeRequest);

    await saveExecutionResult({
      request: executeRequest,
      result,
    });

    return NextResponse.json(
      {
        result: {
          overallStatus: result.overallStatus,
          precheckResults: result.precheckResults,
          actionResults: result.actionResults,
          rollbackResults: result.rollbackResults,
        },
      },
      {
        status: result.overallStatus === "SUCCESS" ? 200 : 207,
      },
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        alertId: executeRequest.alertId,
      },
      "AAM execution failed",
    );

    return NextResponse.json(
      {
        error: "AAM execution failed",
        message: error instanceof Error ? error.message : String(error),
      },
      {
        status: 500,
      },
    );
  }
}
