import { Pool } from "pg";
import { config } from "./config";
import { logger } from "./logger";
import type {
  ExecuteRequest,
  ExecutionResult,
  RollbackResult,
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

  await db.query(`
    ALTER TABLE alert_logs
    ALTER COLUMN result TYPE JSON USING result::text::json;
  `).catch((err: Error) => {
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

export async function saveExecutionResult(params: {
  request: ExecuteRequest;
  result: ExecutionResult;
}): Promise<void> {
  await initDb();

  const client = await getPool().connect();
  try {
    if (!params.result.alertLogId) {
      throw new Error("alertLogId is required to update alert_logs.result");
    }

    await client.query("BEGIN");

    const updateResult = await client.query(
      `
      UPDATE alert_logs
      SET result = $1::json
      WHERE id = $2
      RETURNING id;
      `,
      [
        JSON.stringify(params.result),
        params.result.alertLogId,
      ],
    );

    if (updateResult.rowCount === 0) {
      throw new Error(
        `alert_logs row not found: id=${params.result.alertLogId}`,
      );
    }

    const alertUpdateResult = await client.query(
      `
      UPDATE alerts
      SET status = $1
      WHERE id = $2
      RETURNING id;
      `,
      [
        "done",
        params.request.alertId,
      ],
    );

    if (alertUpdateResult.rowCount === 0) {
      throw new Error(
        `alerts row not found: id=${params.request.alertId}`,
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        alertId: params.result.alertId,
        alertLogId: params.result.alertLogId,
      },
      "failed to save execution result to alert_logs",
    );

    throw error;
  } finally {
    client.release();
  }
}

/**
 * 롤백 실행 결과를 저장한다.
 *
 * - alert_logs.rollback_result 에 단순 상태값 저장:
 *     롤백 성공 → "SUCCESS", 롤백 실패 → "FAILED"
 *     (SKIPPED 스텝은 실패로 보지 않으므로, 전부 성공/스킵이면 "SUCCESS")
 * - 원본 result는 보존하고, alerts.status 는 건드리지 않는다.
 *   ("resolved"는 done 이후 장애 해결 여부를 확인하는 별도 단계의 값)
 */
export async function saveRollbackResult(params: {
  result: RollbackResult;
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
    [JSON.stringify(status), params.result.alertLogId],
  );

  if (updateLog.rowCount === 0) {
    throw new Error(`alert_logs row not found: id=${params.result.alertLogId}`);
  }
}

export async function checkDbConnection(): Promise<boolean> {
  try {
    await initDb();

    const db = getPool();
    await db.query("SELECT 1;");

    return true;
  } catch {
    return false;
  }
}
