import { config } from "./config";
import { logger } from "./logger";
import { runSshCommand } from "./ssh";
import type {
  ExecuteRequest,
  ExecutionResult,
  OverallStatus,
  RollbackRequest,
  RollbackResult,
  Step,
  StepExecutionResult,
} from "./schema";

type StepPhase = "precheck" | "action" | "rollback";

function extractHostFromInstance(instance: string): string {
  const [host] = instance.split(":");
  return host.trim();
}

function resolveTargetHost(params: {
  targetHost?: string;
  instance?: string;
}): string {
  if (params.targetHost) {
    return params.targetHost.trim();
  }

  if (params.instance) {
    return extractHostFromInstance(params.instance);
  }

  throw new Error("Unable to resolve target host: instance/targetHost missing");
}

function isDangerousCommand(command: string): boolean {
  return config.command.dangerousPatterns.some((pattern) =>
    pattern.test(command),
  );
}

function isAllowedCommand(command: string): boolean {
  const normalized = command.trim();

  if (normalized.length === 0) {
    return false;
  }

  if (normalized.length > config.command.maxCommandLength) {
    return false;
  }

  // 필터가 켜진 경우에만 위험 패턴을 차단한다. (기본 OFF → 승인된 command는 전부 실행)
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

  if (!isAllowedCommand(step.command)) {
    const finished = Date.now();

    return {
      id: step.id,
      command: step.command,
      description: step.description,
      status: "SKIPPED",
      targetHost,
      stdout: "",
      stderr: "Command is not allowed by AAM policy",
      exitCode: 1,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      durationSeconds: (finished - started) / 1000,
    };
  }

  if (config.dryRun && phase !== "precheck") {
    const finished = Date.now();

    logger.info(
      {
        phase,
        targetHost,
        command: step.command,
      },
      "DRY_RUN command skipped",
    );

    return {
      id: step.id,
      command: step.command,
      description: step.description,
      status: "SUCCESS",
      targetHost,
      stdout: `[DRY_RUN][${phase}] skipped: ${step.command}`,
      stderr: "",
      exitCode: 0,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      durationSeconds: (finished - started) / 1000,
    };
  }

  const sshResult = await runSshCommand({
    host: targetHost,
    command: step.command,
  });

  const finished = Date.now();

  return {
    id: step.id,
    command: step.command,
    description: step.description,
    status: sshResult.exitCode === 0 ? "SUCCESS" : "FAILED",
    targetHost,
    stdout: sshResult.stdout,
    stderr: sshResult.stderr,
    exitCode: sshResult.exitCode,
    startedAt,
    finishedAt: new Date(finished).toISOString(),
    durationSeconds: (finished - started) / 1000,
  };
}

export async function executePlan(
  request: ExecuteRequest,
): Promise<ExecutionResult> {
  const startedAt = new Date().toISOString();

  const targetHost = resolveTargetHost({
    targetHost: request.targetHost,
    instance: request.instance,
  });

  const precheckResults: StepExecutionResult[] = [];
  const actionResults: StepExecutionResult[] = [];
  const rollbackResults: StepExecutionResult[] = [];

  const buildResult = (overallStatus: OverallStatus): ExecutionResult => ({
    version: request.plan.version,
    alertId: request.alertId,
    alertLogId: request.alertLogId,
    decision: request.decision,
    solutionType: request.solutionType,
    approvedBy: request.approvedBy,
    approvedAt: request.approvedAt,
    instance: request.instance,
    targetHost,
    dryRun: config.dryRun,
    overallStatus,
    precheckResults,
    actionResults,
    rollbackResults,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  logger.info(
    {
      alertId: request.alertId,
      alertLogId: request.alertLogId,
      solutionType: request.solutionType,
      instance: request.instance,
      targetHost,
      dryRun: config.dryRun,
    },
    "AAM execution started",
  );

  for (const step of request.plan.prechecks) {
    const result = await runStep(step, targetHost, "precheck");
    precheckResults.push(result);

    if (result.status !== "SUCCESS") {
      return buildResult("PRECHECK_FAILED");
    }
  }

  let actionFailed = false;

  for (const step of request.plan.actions) {
    const result = await runStep(step, targetHost, "action");
    actionResults.push(result);

    if (result.status !== "SUCCESS") {
      actionFailed = true;
      break;
    }
  }

  if (!actionFailed) {
    return buildResult("SUCCESS");
  }

  if (request.plan.rollback.length === 0) {
    return buildResult("ACTION_FAILED_NO_ROLLBACK");
  }

  let rollbackFailed = false;

  // action 실패 시 모든 rollback 단계를 실행한다.
  // (한 스텝이 실패해도 멈추지 않고 나머지 롤백을 끝까지 시도한다.)
  // SKIPPED(적용할 필요 없어 건너뜀)는 실패로 보지 않고, FAILED만 실패로 집계한다.
  for (const step of request.plan.rollback) {
    const result = await runStep(step, targetHost, "rollback");
    rollbackResults.push(result);

    if (result.status === "FAILED") {
      rollbackFailed = true;
    }
  }

  return buildResult(
    rollbackFailed
      ? "ACTION_FAILED_ROLLBACK_FAILED"
      : "ACTION_FAILED_ROLLBACK_SUCCEEDED",
  );
}

/**
 * 독립 롤백 실행.
 *
 * WMS → SRM → (ssh 타입) → AAM 경로로 들어오며, 성공/실패와 무관하게
 * "해결책 적용 전 상태로 되돌리는" 롤백 명령어를 SSH로 실행한다.
 */
export async function executeRollback(
  request: RollbackRequest,
): Promise<RollbackResult> {
  const startedAt = new Date().toISOString();

  const targetHost = resolveTargetHost({
    targetHost: request.targetHost,
    instance: request.instance,
  });

  logger.info(
    {
      alertId: request.alertId,
      alertLogId: request.alertLogId,
      solutionType: request.solutionType,
      targetHost,
      dryRun: config.dryRun,
      steps: request.rollback.length,
    },
    "AAM rollback started",
  );

  const rollbackResults: StepExecutionResult[] = [];
  let rollbackFailed = false;

  // 모든 rollback 단계를 끝까지 실행한다. (한 스텝 실패해도 중단하지 않음)
  // SKIPPED는 실패로 보지 않고, FAILED만 실패로 집계한다.
  for (const step of request.rollback) {
    const result = await runStep(step, targetHost, "rollback");
    rollbackResults.push(result);

    if (result.status === "FAILED") {
      rollbackFailed = true;
    }
  }

  return {
    alertId: request.alertId,
    alertLogId: request.alertLogId,
    solutionType: request.solutionType,
    targetHost,
    dryRun: config.dryRun,
    overallStatus: rollbackFailed ? "ROLLBACK_FAILED" : "ROLLBACK_SUCCEEDED",
    rollbackResults,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
