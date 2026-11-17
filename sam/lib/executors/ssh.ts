import { config } from "../config";
import { logger } from "../logger";
import { saveExecutionResult, saveRollbackResult } from "../db";
import {
  resolveNodeTarget,
  runStepViaAgent,
  type NodeTarget,
} from "../node-agent";
import { runSshCommand } from "../ssh-node";
import type {
  ExecuteOutcome,
  OverallStatus,
  RollbackOutcome,
  RoutingRequest,
  Step,
  StepExecutionResult,
} from "../schema";
import type { RollbackContext, SolutionExecutor } from "./types";

type StepPhase = "precheck" | "action" | "rollback";

/**
 * ssh 타입 executor (구 AAM).
 *
 * 문제 노드에 직접 SSH로 접속해 plan(precheck/action/rollback)을 실행하고,
 * 결과를 alert_logs.result 에 저장한다. (예전엔 별도 AAM 서비스가 했던 일)
 */

function extractHostFromInstance(instance?: string): string {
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

function isDangerousCommand(command: string): boolean {
  return config.command.dangerousPatterns.some((pattern) =>
    pattern.test(command),
  );
}

function isAllowedCommand(command: string): boolean {
  const normalized = command.trim();
  if (normalized.length === 0) return false;
  if (normalized.length > config.command.maxCommandLength) return false;
  if (config.command.filterEnabled && isDangerousCommand(normalized)) {
    return false;
  }
  return true;
}

async function runStep(
  step: Step,
  targetHost: string,
  phase: StepPhase,
): Promise<StepExecutionResult> {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();

  const finish = (
    overrides: Partial<StepExecutionResult> & {
      command: string;
      status: StepExecutionResult["status"];
      stdout: string;
      stderr: string;
      exitCode: number;
    },
  ): StepExecutionResult => {
    const finished = Date.now();
    return {
      id: step.id,
      description: step.description,
      targetHost,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      durationSeconds: (finished - started) / 1000,
      ...overrides,
    };
  };

  if (!isAllowedCommand(step.command)) {
    return finish({
      command: step.command,
      status: "SKIPPED",
      stdout: "",
      stderr: "Command is not allowed by SAM policy",
      exitCode: 1,
    });
  }

  // precheck는 DRY_RUN에서도 실제 실행한다(읽기 전용 점검). action/rollback만 스킵.
  if (config.dryRun && phase !== "precheck") {
    logger.info({ phase, targetHost, command: step.command }, "DRY_RUN command skipped");
    return finish({
      command: step.command,
      status: "SUCCESS",
      stdout: `[DRY_RUN][${phase}] skipped: ${step.command}`,
      stderr: "",
      exitCode: 0,
    });
  }

  const sshResult = await runSshCommand({ host: targetHost, command: step.command });

  return finish({
    command: step.command,
    status: sshResult.exitCode === 0 ? "SUCCESS" : "FAILED",
    stdout: sshResult.stdout,
    stderr: sshResult.stderr,
    exitCode: sshResult.exitCode,
  });
}

/** 경로에 맞춰 한 스텝을 실행한다. ssh 경로는 기존 runStep 그대로. */
function runNodeStep(
  target: NodeTarget,
  step: Step,
  targetHost: string,
  phase: StepPhase,
  approval: string | null,
): Promise<StepExecutionResult> {
  return target.via === "agent"
    ? runStepViaAgent(step, target, targetHost, phase, approval)
    : runStep(step, targetHost, phase);
}

/** 결과 · 로그에 남길 실행 경로 정보 */
function describeNodeTarget(target: NodeTarget) {
  return target.via === "agent"
    ? { execPath: "agent" as const, agentPod: target.pod, nodeName: target.nodeName }
    : {
        execPath: "ssh" as const,
        ...(target.note ? { execPathNote: target.note } : {}),
      };
}

export const sshExecutor: SolutionExecutor = {
  solutionType: "ssh",

  async execute(request: RoutingRequest): Promise<ExecuteOutcome> {
    const startedAt = new Date().toISOString();
    const targetHost = resolveTargetHost({
      targetHost: request.targetHost,
      instance: request.instance,
    });
    const nodeTarget = await resolveNodeTarget(request.alertId, targetHost);
    const via = describeNodeTarget(nodeTarget);
    const approval = request.approval ?? null;

    logger.info(
      {
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        targetHost,
        ...via,
        dryRun: config.dryRun,
      },
      "SAM node execution started",
    );

    const precheckResults: StepExecutionResult[] = [];
    const actionResults: StepExecutionResult[] = [];
    const rollbackResults: StepExecutionResult[] = [];

    let overallStatus: OverallStatus = "SUCCESS";

    for (const step of request.plan.prechecks) {
      const result = await runNodeStep(nodeTarget, step, targetHost, "precheck", approval);
      precheckResults.push(result);
      if (result.status !== "SUCCESS") {
        overallStatus = "PRECHECK_FAILED";
        break;
      }
    }

    let actionFailed = false;
    if (overallStatus === "SUCCESS") {
      for (const step of request.plan.actions) {
        const result = await runNodeStep(nodeTarget, step, targetHost, "action", approval);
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
          const result = await runNodeStep(nodeTarget, step, targetHost, "rollback", approval);
          rollbackResults.push(result);
          if (result.status === "FAILED") rollbackFailed = true;
        }
        overallStatus = rollbackFailed
          ? "ACTION_FAILED_ROLLBACK_FAILED"
          : "ACTION_FAILED_ROLLBACK_SUCCEEDED";
      }
    }

    const outcome: ExecuteOutcome = {
      solutionType: "ssh",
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
        ...via,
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
        "ssh rollback requires a targetHost recovered from alert_logs.result",
      );
    }

    const targetHost = context.targetHost;
    const nodeTarget = await resolveNodeTarget(context.alertId, targetHost);
    const approval = context.approval;

    logger.info(
      {
        alertId: context.alertId,
        alertLogId: context.alertLogId,
        target: targetHost,
        ...describeNodeTarget(nodeTarget),
        dryRun: config.dryRun,
        steps: context.rollback.length,
      },
      "SAM node rollback started",
    );

    const rollbackResults: StepExecutionResult[] = [];
    let rollbackFailed = false;

    for (const step of context.rollback) {
      const result = await runNodeStep(nodeTarget, step, targetHost, "rollback", approval);
      rollbackResults.push(result);
      if (result.status === "FAILED") rollbackFailed = true;
    }

    const outcome: RollbackOutcome = {
      solutionType: "ssh",
      target: context.targetHost,
      overallStatus: rollbackFailed ? "ROLLBACK_FAILED" : "ROLLBACK_SUCCEEDED",
      rollbackResults,
    };

    await saveRollbackResult({ alertLogId: context.alertLogId, result: outcome });

    return outcome;
  },
};
