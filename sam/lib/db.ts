import { Pool } from "pg";
import { config } from "./config";
import { logger } from "./logger";
import {
  SOLUTION_TYPES,
  type ExecuteOutcome,
  type RollbackOutcome,
  type RouteInfo,
  type SolutionType,
} from "./schema";

let pool: Pool | null = null;
let initPromise: Promise<void> | null = null;

function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: config.db.url,
    });
  }

  return pool;
}

async function _doInit(): Promise<void> {
  const db = getPool();

  await db.query(`
    ALTER TABLE alert_logs
    ADD COLUMN IF NOT EXISTS result JSON;
  `);

  // 레거시(text 컬럼) 호환: 이미 JSON이면 불필요하므로 실패해도 무시.
  await db
    .query(`
      ALTER TABLE alert_logs
      ALTER COLUMN result TYPE JSON USING result::text::json;
    `)
    .catch((err: Error) => {
      logger.warn(
        { err: err.message },
        "ALTER COLUMN result TYPE skipped (already JSON or unnecessary)",
      );
    });

  await db.query(`
    ALTER TABLE alert_logs
    ADD COLUMN IF NOT EXISTS rollback_result JSON;
  `);
}

async function initDb(): Promise<void> {
  return (initPromise ??= _doInit());
}

/**
 * 롤백 게이트: alertId로 alerts.status를 조회한다.
 * 해결책 적용 전(예: pending)인 경우 롤백을 막기 위함.
 */
export async function getAlertStatus(alertId: number): Promise<string | null> {
  await initDb();

  const result = await getPool().query<{ status: string | null }>(
    `SELECT status FROM alerts WHERE id = $1;`,
    [alertId],
  );

  if (result.rowCount === 0) {
    return null;
  }

  return result.rows[0].status;
}

/**
 * 롤백 라우팅을 위해 원래 실행 정보를 복원한다.
 * alert_logs.result 에는 ssh/k8s executor가 동일한 형태로 solutionType/targetHost를 기록한다.
 * (구버전 데이터 호환: 과거 `type` 키도 함께 읽는다.)
 */
export async function getRouteInfo(
  alertLogId: number,
): Promise<RouteInfo | null> {
  await initDb();

  const result = await getPool().query<{
    result: {
      solutionType?: SolutionType;
      type?: SolutionType;
      targetHost?: string;
      node?: string;
    } | null;
  }>(`SELECT result FROM alert_logs WHERE id = $1;`, [alertLogId]);

  if (result.rowCount === 0 || !result.rows[0].result) {
    return null;
  }

  const stored = result.rows[0].result;
  const solutionType = stored.solutionType ?? stored.type;

  if (!solutionType || !SOLUTION_TYPES.includes(solutionType as SolutionType)) {
    return null;
  }

  return {
    solutionType,
    targetHost: stored.targetHost ?? null,
    node: stored.node ?? null,
  };
}

/**
 * k8s executor의 실행 결과를 저장한다. (ssh는 AAM이 직접 저장하므로 호출하지 않음)
 * - alert_logs.result 갱신
 * - alerts.status = "done"
 */
export async function saveExecutionResult(params: {
  alertId: number;
  alertLogId?: number;
  result: ExecuteOutcome & Record<string, unknown>;
}): Promise<void> {
  await initDb();

  if (!params.alertLogId) {
    throw new Error("alertLogId is required to update alert_logs.result");
  }

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");

    const updateResult = await client.query(
      `
      UPDATE alert_logs
      SET result = $1::json
      WHERE id = $2
      RETURNING id;
      `,
      [JSON.stringify(params.result), params.alertLogId],
    );

    if (updateResult.rowCount === 0) {
      throw new Error(`alert_logs row not found: id=${params.alertLogId}`);
    }

    const alertUpdate = await client.query(
      `
      UPDATE alerts
      SET status = $1
      WHERE id = $2
      RETURNING id;
      `,
      ["done", params.alertId],
    );

    if (alertUpdate.rowCount === 0) {
      throw new Error(`alerts row not found: id=${params.alertId}`);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        alertId: params.alertId,
        alertLogId: params.alertLogId,
      },
      "SAM failed to save k8s execution result",
    );

    throw error;
  } finally {
    client.release();
  }
}

/**
 * k8s executor의 롤백 결과를 저장한다.
 * - alert_logs.rollback_result 에 단순 상태값 저장:
 *     롤백 성공 → "SUCCESS", 롤백 실패 → "FAILED" (SKIPPED는 실패로 보지 않음)
 * - alerts.status 는 건드리지 않는다. (resolved는 별도 장애 해결 확인 단계의 값)
 */
export async function saveRollbackResult(params: {
  alertLogId: number;
  result: RollbackOutcome;
}): Promise<void> {
  await initDb();

  const status =
    params.result.overallStatus === "ROLLBACK_SUCCEEDED" ? "SUCCESS" : "FAILED";

  const updateLog = await getPool().query(
    `
    UPDATE alert_logs
    SET rollback_result = $1::json
    WHERE id = $2
    RETURNING id;
    `,
    [JSON.stringify(status), params.alertLogId],
  );

  if (updateLog.rowCount === 0) {
    throw new Error(`alert_logs row not found: id=${params.alertLogId}`);
  }
}

export async function checkDbConnection(): Promise<boolean> {
  try {
    await initDb();
    await getPool().query("SELECT 1;");
    return true;
  } catch {
    return false;
  }
}
