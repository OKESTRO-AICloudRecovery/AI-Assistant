import { config } from "../config";
import { logger } from "../logger";
import { saveExecutionResult, saveRollbackResult } from "../db";
import { resolveNodeTarget, runStepViaAgent } from "../node-agent";
import { notExecutedResults } from "../runner";
import type {
  ExecuteOutcome,
  OverallStatus,
  RollbackOutcome,
  RoutingRequest,
  StepExecutionResult,
} from "../schema";
import type { RollbackContext, SolutionExecutor } from "./types";

/**
 * node 타입 executor (예전 이름 ssh).
 *
 * 문제 노드의 node-action-agent(DaemonSet)가 클러스터 apiserver pods/proxy 를 거쳐 받은 명령을 그 노드에서 실행한다
 * (design/EXECUTION-PATH). 조치용 토큰이나 그 노드의 준비된 에이전트를 못 찾으면 실행하지 않고,
 * 단계마다 SKIPPED 와 이유를 남긴다. 결과는 alert_logs.result 에 저장한다.
 */

function extractHostFromInstance(instance?: string | null): string {
  if (!instance) return "";
  const [host] = instance.split(":");
  return host.trim();
}

function resolveTargetHost(p: {
  targetHost?: string | null;
  instance?: string | null;
}): string {
  if (p.targetHost) return p.targetHost.trim();
  if (p.instance) return extractHostFromInstance(p.instance);
  throw new Error("Unable to resolve target host: instance/targetHost missing");
}

export const nodeExecutor: SolutionExecutor = {
  solutionType: "node",

  async execute(request: RoutingRequest): Promise<ExecuteOutcome> {
    const startedAt = new Date().toISOString();
    const targetHost = resolveTargetHost({
      targetHost: request.targetHost,
      instance: request.instance,
    });
    const target = await resolveNodeTarget(request.alertId, targetHost);
    const approval = request.approval ?? null;

    logger.info(
      {
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        targetHost,
        agentPod: target.ok ? target.pod : null,
        dryRun: config.dryRun,
      },
      "SAM node execution started",
    );

    const precheckResults: StepExecutionResult[] = [];
    const actionResults: StepExecutionResult[] = [];
    const rollbackResults: StepExecutionResult[] = [];

    let overallStatus: OverallStatus = "SUCCESS";

    if (!target.ok) {
      precheckResults.push(...notExecutedResults(request.plan.prechecks, targetHost, target.reason));
      actionResults.push(...notExecutedResults(request.plan.actions, targetHost, target.reason));
      overallStatus = "FAILED";
    } else {
      for (const step of request.plan.prechecks) {
        const result = await runStepViaAgent(step, target, targetHost, "precheck", approval);
        precheckResults.push(result);
        if (result.status !== "SUCCESS") {
          overallStatus = "PRECHECK_FAILED";
          break;
        }
      }

      let actionFailed = false;
      if (overallStatus === "SUCCESS") {
        for (const step of request.plan.actions) {
          const result = await runStepViaAgent(step, target, targetHost, "action", approval);
          actionResults.push(result);
          if (result.status !== "SUCCESS") {
            actionFailed = true;
            break;
          }
        }
      }

      if (actionFailed) {
        if (request.plan.rollback.length === 0) {
          overallStatus = "ACTION_FAILED_NO_ROLLBACK";
        } else {
          let rollbackFailed = false;
          for (const step of request.plan.rollback) {
            const result = await runStepViaAgent(step, target, targetHost, "rollback", approval);
            rollbackResults.push(result);
            if (result.status === "FAILED") rollbackFailed = true;
          }
          overallStatus = rollbackFailed
            ? "ACTION_FAILED_ROLLBACK_FAILED"
            : "ACTION_FAILED_ROLLBACK_SUCCEEDED";
        }
      }
    }

    const outcome: ExecuteOutcome = {
      solutionType: "node",
      target: targetHost,
      overallStatus,
      precheckResults,
      actionResults,
      rollbackResults,
    };

    // 롤백 라우팅 복원을 위해 solutionType/targetHost 포함하여 저장 (k8s executor와 동일)
    await saveExecutionResult({
      alertId: request.alertId,
      alertLogId: request.alertLogId,
      result: {
        ...outcome,
        version: request.plan.version,
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        decision: request.decision,
        approvedBy: request.approvedBy,
        approvedAt: request.approvedAt,
        instance: request.instance,
        targetHost,
        execPath: "agent",
        ...(target.ok
          ? { agentPod: target.pod, nodeName: target.nodeName }
          : { error: target.reason }),
        dryRun: config.dryRun,
        startedAt,
        finishedAt: new Date().toISOString(),
      },
    });

    return outcome;
  },

  async rollback(context: RollbackContext): Promise<RollbackOutcome> {
    if (!context.targetHost) {
      throw new Error(
        "node rollback requires a targetHost recovered from alert_logs.result",
      );
    }

    const targetHost = context.targetHost;
    const target = await resolveNodeTarget(context.alertId, targetHost);

    logger.info(
      {
        alertId: context.alertId,
        alertLogId: context.alertLogId,
        target: targetHost,
        agentPod: target.ok ? target.pod : null,
        dryRun: config.dryRun,
        steps: context.rollback.length,
      },
      "SAM node rollback started",
    );

    const rollbackResults: StepExecutionResult[] = [];
    let rollbackFailed = false;

    if (!target.ok) {
      rollbackResults.push(...notExecutedResults(context.rollback, targetHost, target.reason));
      rollbackFailed = true;
    } else {
      for (const step of context.rollback) {
        const result = await runStepViaAgent(step, target, targetHost, "rollback", context.approval);
        rollbackResults.push(result);
        if (result.status === "FAILED") rollbackFailed = true;
      }
    }

    const outcome: RollbackOutcome = {
      solutionType: "node",
      target: targetHost,
      overallStatus: rollbackFailed ? "ROLLBACK_FAILED" : "ROLLBACK_SUCCEEDED",
      rollbackResults,
    };

    await saveRollbackResult({ alertLogId: context.alertLogId, result: outcome });

    return outcome;
  },
};
