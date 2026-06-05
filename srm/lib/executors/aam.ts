import { config } from "../config";
import { logger } from "../logger";
import type {
  ExecuteOutcome,
  OverallStatus,
  RollbackOutcome,
  RollbackOverallStatus,
  RoutingRequest,
  StepExecutionResult,
} from "../schema";
import type { RollbackContext, SolutionExecutor } from "./types";

function extractHostFromInstance(instance?: string): string {
  if (!instance) return "";
  const [host] = instance.split(":");
  return host.trim();
}

async function postToAam(
  path: string,
  payload: unknown,
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    config.aam.requestTimeoutMs,
  );

  try {
    const response = await fetch(`${config.aam.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.aam.bearerToken}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

type AamExecuteBody = {
  result?: {
    overallStatus?: OverallStatus;
    precheckResults?: StepExecutionResult[];
    actionResults?: StepExecutionResult[];
    rollbackResults?: StepExecutionResult[];
  };
  error?: string;
};

type AamRollbackBody = {
  result?: {
    overallStatus?: RollbackOverallStatus;
    rollbackResults?: StepExecutionResult[];
  };
  error?: string;
};

/**
 * ssh 타입 executor.
 * 해결책을 AAM(/api/execute, /api/rollback)으로 위임한다. 결과 영속화는 AAM이 담당.
 */
export const aamExecutor: SolutionExecutor = {
  solutionType: "ssh",

  async execute(request: RoutingRequest): Promise<ExecuteOutcome> {
    const target =
      request.targetHost || extractHostFromInstance(request.instance);

    logger.info(
      {
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        target,
        aam: config.aam.baseUrl,
      },
      "SRM forwarding ssh solution to AAM",
    );

    const { status, body } = await postToAam("/api/execute", {
      alertId: request.alertId,
      alertLogId: request.alertLogId,
      decision: request.decision,
      solutionType: "ssh",
      approvedBy: request.approvedBy,
      approvedAt: request.approvedAt,
      instance: request.instance,
      targetHost: request.targetHost,
      plan: request.plan,
    });

    const typed = (body ?? {}) as AamExecuteBody;

    if (!typed.result) {
      throw new Error(
        `AAM /api/execute failed (status=${status}): ${typed.error ?? "unknown error"}`,
      );
    }

    return {
      solutionType: "ssh",
      target,
      overallStatus: typed.result.overallStatus ?? "FAILED",
      precheckResults: typed.result.precheckResults ?? [],
      actionResults: typed.result.actionResults ?? [],
      rollbackResults: typed.result.rollbackResults ?? [],
      raw: body,
    };
  },

  async rollback(context: RollbackContext): Promise<RollbackOutcome> {
    if (!context.targetHost) {
      throw new Error(
        "ssh rollback requires a targetHost recovered from alert_logs.result",
      );
    }

    logger.info(
      {
        alertId: context.alertId,
        alertLogId: context.alertLogId,
        target: context.targetHost,
        aam: config.aam.baseUrl,
      },
      "SRM forwarding ssh rollback to AAM",
    );

    const { status, body } = await postToAam("/api/rollback", {
      alertId: context.alertId,
      alertLogId: context.alertLogId,
      solutionType: "ssh",
      targetHost: context.targetHost,
      rollback: context.rollback,
    });

    const typed = (body ?? {}) as AamRollbackBody;

    if (!typed.result) {
      throw new Error(
        `AAM /api/rollback failed (status=${status}): ${typed.error ?? "unknown error"}`,
      );
    }

    return {
      solutionType: "ssh",
      target: context.targetHost,
      overallStatus: typed.result.overallStatus ?? "ROLLBACK_FAILED",
      rollbackResults: typed.result.rollbackResults ?? [],
      raw: body,
    };
  },
};
