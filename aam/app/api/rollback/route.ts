import { NextResponse } from "next/server";
import { verifyRequestAuth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { RollbackRequestSchema } from "@/lib/schema";
import { executeRollback } from "@/lib/actions";
import { saveRollbackResult } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * SRM이 위임한 ssh 타입 롤백을 실행한다.
 *
 * 롤백 허용 여부(상태 게이트)는 SRM(/api/rollback)에서 이미 검증된 상태로 들어온다.
 * AAM은 IP 허용목록 + Bearer 토큰으로 SRM 호출만 신뢰한다.
 */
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

    return NextResponse.json({ error: auth.message }, { status: auth.status });
  }

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = RollbackRequestSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid request schema",
        issues: parsed.error.issues,
      },
      { status: 400 },
    );
  }

  const rollbackRequest = parsed.data;

  try {
    const result = await executeRollback(rollbackRequest);

    await saveRollbackResult({ result });

    return NextResponse.json(
      {
        result: {
          overallStatus: result.overallStatus,
          rollbackResults: result.rollbackResults,
        },
      },
      {
        status: result.overallStatus === "ROLLBACK_SUCCEEDED" ? 200 : 207,
      },
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        alertId: rollbackRequest.alertId,
        alertLogId: rollbackRequest.alertLogId,
      },
      "AAM rollback failed",
    );

    return NextResponse.json(
      {
        error: "AAM rollback failed",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 500 },
    );
  }
}
