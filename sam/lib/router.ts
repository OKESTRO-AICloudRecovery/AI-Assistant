import { config } from "./config";
import { logger } from "./logger";
import { getAlertStatus, getRouteInfo } from "./db";
import { k3sExecutor } from "./executors/k3s";
import { nodeExecutor } from "./executors/node";
import type { RollbackContext, SolutionExecutor } from "./executors/types";
import type {
  ExecuteOutcome,
  RollbackOutcome,
  RollbackRequest,
  RoutingRequest,
  SolutionType,
} from "./schema";

/**
 * 타입 → executor 레지스트리.
 * 새 타입(예: vm, db ...) 추가 시 여기에 executor 한 줄만 등록하면 된다.
 */
const executors: Record<SolutionType, SolutionExecutor> = {
  node: nodeExecutor,
  k8s: k3sExecutor,
};

function getExecutor(solutionType: SolutionType): SolutionExecutor {
  const executor = executors[solutionType];
  if (!executor) {
    throw new Error(
      `No executor registered for solution type: ${solutionType}`,
    );
  }
  return executor;
}

/**
 * n8n 해결책 라우팅: type에 맞는 executor로 위임한다.
 */
export async function routeSolution(
  request: RoutingRequest,
): Promise<ExecuteOutcome> {
  const executor = getExecutor(request.solutionType);

  logger.info(
    {
      alertId: request.alertId,
      alertLogId: request.alertLogId,
      solutionType: request.solutionType,
    },
    "SAM routing solution",
  );

  return executor.execute(request);
}

export type RollbackRouteResult =
  | { ok: true; outcome: RollbackOutcome }
  | { ok: false; status: number; message: string };

/**
 * WMS 롤백 라우팅.
 *
 * 1) alerts.status 게이트: done/resolved 일 때만 허용 (해결책 적용 전이면 차단)
 * 2) alert_logs.result에서 원래 executor(type/target) 복원
 * 3) 해당 executor로 롤백 위임
 */
export async function routeRollback(
  request: RollbackRequest,
): Promise<RollbackRouteResult> {
  const status = await getAlertStatus(request.alertId);

  if (status === null) {
    return {
      ok: false,
      status: 404,
      message: `alert not found: id=${request.alertId}`,
    };
  }

  if (!config.rollbackAllowedStatuses.includes(status)) {
    return {
      ok: false,
      status: 409,
      message: `rollback not allowed for alert status="${status}" (allowed: ${config.rollbackAllowedStatuses.join(", ")})`,
    };
  }

  const routeInfo = await getRouteInfo(request.alertLogId);

  if (!routeInfo) {
    return {
      ok: false,
      status: 404,
      message: `no applied solution found for alertLogId=${request.alertLogId}`,
    };
  }

  const executor = getExecutor(routeInfo.solutionType);

  const context: RollbackContext = {
    alertId: request.alertId,
    alertLogId: request.alertLogId,
    targetHost: routeInfo.targetHost,
    node: routeInfo.node,
    rollback: request.rollback,
    approval: request.approval ?? null,
  };

  logger.info(
    {
      alertId: request.alertId,
      alertLogId: request.alertLogId,
      solutionType: routeInfo.solutionType,
      status,
    },
    "SAM routing rollback",
  );

  const outcome = await executor.rollback(context);

  return { ok: true, outcome };
}
