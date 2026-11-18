import { Pool } from "pg";
import { config } from "./config";
import { logger } from "./logger";
import {
  SOLUTION_TYPES,
  normalizeSolutionType,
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
 * alert_logs.result 에는 node/k8s executor가 동일한 형태로 solutionType/targetHost를 기록한다.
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
  // 예전 실행 기록의 타입 이름 ssh 는 node 로 읽는다
  const solutionType = normalizeSolutionType(stored.solutionType ?? stored.type) as
    | SolutionType
    | undefined;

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
 * k8s apiserver 경로 · 노드 에이전트 경로: 알람이 속한 클러스터를 찾는다.
 *  - cluster: alerts.labels(JSON 문자열)의 cluster 라벨 (Prometheus external_labels)
 *  - ownerId: 알람을 소유한 WMS 계정. 같은 cluster 이름이 여러 고객사에 있을 때 구분한다.
 *  - node: alerts.labels 의 node 라벨 (노드 에이전트 파드를 고를 때 쓴다. 없으면 null)
 */
export async function getAlertClusterScope(
  alertId: number,
): Promise<{
  cluster: string | null;
  ownerId: string | null;
  node: string | null;
} | null> {
  await initDb();

  const result = await getPool().query<{
    labels: string | null;
    owner_id: string | null;
  }>(`SELECT labels, owner_id FROM alerts WHERE id = $1;`, [alertId]);

  if (result.rowCount === 0) {
    return null;
  }

  const row = result.rows[0];
  let labels: Record<string, unknown> = {};
  try {
    const parsed: unknown = row.labels ? JSON.parse(row.labels) : null;
    if (parsed && typeof parsed === "object") {
      labels = parsed as Record<string, unknown>;
    }
  } catch {
    labels = {};
  }
  const label = (key: string): string | null => {
    const value = labels[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };

  return {
    cluster: label("cluster"),
    ownerId: row.owner_id ?? null,
    node: label("node"),
  };
}

/**
 * k8s apiserver 경로: cluster 종류 노드의 metadata(JSON 문자열)를 찾는다. 없으면 null.
 * MCP(mcp_server/common/cluster_conn.py)와 같은 규칙 — ownerId 가 있으면 그 계정으로 한정하고,
 * 없는데 같은 이름이 여러 계정에 걸쳐 있으면 어느 고객사인지 모호하므로 에러를 던진다.
 */
export async function findClusterMetadata(
  cluster: string,
  ownerId: string | null,
): Promise<string | null> {
  await initDb();

  if (ownerId) {
    const result = await getPool().query<{ metadata: string | null }>(
      `
      SELECT metadata FROM nodes
      WHERE kind = 'cluster' AND cluster = $1 AND owner_id = $2
      ORDER BY updated_at DESC
      LIMIT 1;
      `,
      [cluster, ownerId],
    );
    return result.rowCount ? result.rows[0].metadata : null;
  }

  const result = await getPool().query<{
    metadata: string | null;
    owner_id: string | null;
  }>(
    `
    SELECT metadata, owner_id FROM nodes
    WHERE kind = 'cluster' AND cluster = $1
    ORDER BY updated_at DESC;
    `,
    [cluster],
  );

  if (!result.rowCount) {
    return null;
  }

  if (new Set(result.rows.map((row) => row.owner_id)).size > 1) {
    throw new Error(
      `cluster '${cluster}' 가 여러 계정에 등록돼 있어 어느 것인지 정할 수 없습니다`,
    );
  }

  return result.rows[0].metadata;
}

/**
 * node · k8s executor의 실행 결과를 저장한다.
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
