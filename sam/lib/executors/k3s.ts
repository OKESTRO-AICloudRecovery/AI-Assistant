import { config } from "../config";
import { logger } from "../logger";
import { saveExecutionResult, saveRollbackResult } from "../db";
import {
  resolveK8sTarget,
  runStepViaApiserver,
  type K8sTarget,
} from "../k8s-target";
import { parseNodeName, runStepOnMaster, type StepPhase } from "../runner";
import type {
  ExecuteOutcome,
  OverallStatus,
  RollbackOutcome,
  RoutingRequest,
  Step,
  StepExecutionResult,
} from "../schema";
import type { RollbackContext, SolutionExecutor } from "./types";

/** 경로에 맞춰 한 스텝을 실행한다. ssh 경로는 기존 runStepOnMaster 그대로. */
function runK8sStep(
  target: K8sTarget,
  step: Step,
  phase: StepPhase,
  node: string | null,
): Promise<StepExecutionResult> {
  return target.via === "apiserver"
    ? runStepViaApiserver(step, target.conn, phase, node)
    : runStepOnMaster(step, target.host, phase, node);
}

/** 결과 · 로그에 남길 실행 경로 정보 */
function describeTarget(target: K8sTarget) {
  return target.via === "apiserver"
    ? {
        target: target.conn.apiUrl,
        execPath: "apiserver" as const,
        cluster: target.conn.cluster,
      }
    : {
        target: target.host,
        execPath: "ssh" as const,
        ...(target.note ? { execPathNote: target.note } : {}),
      };
}

/**
 * k8s 타입 executor.
 *
 * "쿠버네티스 문제는 쿠버네티스 명령어로만 해결한다"는 전제에 따라 kubectl 명령을 실행한다.
 *  - 기본(K8S_EXEC_MODE=ssh): k3s 마스터 노드에 SSH로 접속해 kubectl 실행
 *  - K8S_EXEC_MODE=apiserver: 알람 클러스터에 조치용 토큰이 등록돼 있으면 SAM 안에서 kubectl 로
 *    apiserver 를 직접 호출 (없으면 그 요청은 SSH 경로)
 */
export const k3sExecutor: SolutionExecutor = {
  solutionType: "k8s",

  async execute(request: RoutingRequest): Promise<ExecuteOutcome> {
    const startedAt = new Date().toISOString();
    const target = await resolveK8sTarget(request.alertId);
    const where = describeTarget(target);

    // instance에서 문제 노드 이름을 파싱한다. 명령의 {{NODE}} 치환에 사용.
    const node = parseNodeName(request.instance);

    logger.info(
      {
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        ...where,
        node,
        dryRun: config.dryRun,
      },
      "SAM k8s execution started",
    );

    const precheckResults: StepExecutionResult[] = [];
    const actionResults: StepExecutionResult[] = [];
    const rollbackResults: StepExecutionResult[] = [];

    let overallStatus: OverallStatus = "SUCCESS";

    // prechecks
    for (const step of request.plan.prechecks) {
      const result = await runK8sStep(target, step, "precheck", node);
      precheckResults.push(result);
      if (result.status !== "SUCCESS") {
        overallStatus = "PRECHECK_FAILED";
        break;
      }
    }

    // actions
    let actionFailed = false;
    if (overallStatus === "SUCCESS") {
      for (const step of request.plan.actions) {
        const result = await runK8sStep(target, step, "action", node);
        actionResults.push(result);
        if (result.status !== "SUCCESS") {
          actionFailed = true;
          break;
        }
      }
    }

    // rollback on action failure
    if (actionFailed) {
      if (request.plan.rollback.length === 0) {
        overallStatus = "ACTION_FAILED_NO_ROLLBACK";
      } else {
        let rollbackFailed = false;
        // action 실패 시 모든 rollback 단계를 끝까지 실행한다.
        // SKIPPED는 실패로 보지 않고 FAILED만 실패로 집계한다.
        for (const step of request.plan.rollback) {
          const result = await runK8sStep(target, step, "rollback", node);
          rollbackResults.push(result);
          if (result.status === "FAILED") {
            rollbackFailed = true;
          }
        }
        overallStatus = rollbackFailed
          ? "ACTION_FAILED_ROLLBACK_FAILED"
          : "ACTION_FAILED_ROLLBACK_SUCCEEDED";
      }
    }

    const outcome: ExecuteOutcome = {
      solutionType: "k8s",
      target: where.target,
      overallStatus,
      precheckResults,
      actionResults,
      rollbackResults,
    };

    // alert_logs.result 에 solutionType/targetHost/node 포함하여 저장
    // (롤백 라우팅 복원 + 롤백 명령의 {{NODE}} 치환용). execPath 는 어느 경로로 실행했는지 기록.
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
        targetHost: where.target,
        ...where,
        node,
        dryRun: config.dryRun,
        startedAt,
        finishedAt: new Date().toISOString(),
      },
    });

    return outcome;
  },

  async rollback(context: RollbackContext): Promise<RollbackOutcome> {
    const target = await resolveK8sTarget(context.alertId);
    const where = describeTarget(target);

    logger.info(
      {
        alertId: context.alertId,
        alertLogId: context.alertLogId,
        ...where,
        dryRun: config.dryRun,
        steps: context.rollback.length,
      },
      "SAM k8s rollback started",
    );

    const rollbackResults: StepExecutionResult[] = [];
    let rollbackFailed = false;

    // 모든 rollback 단계를 끝까지 실행한다. (한 스텝 실패해도 중단하지 않음)
    // SKIPPED는 실패로 보지 않고 FAILED만 실패로 집계한다.
    // {{NODE}} 치환은 DB에서 복원한 node(context.node)를 사용한다.
    for (const step of context.rollback) {
      const result = await runK8sStep(target, step, "rollback", context.node);
      rollbackResults.push(result);
      if (result.status === "FAILED") {
        rollbackFailed = true;
      }
    }

    const outcome: RollbackOutcome = {
      solutionType: "k8s",
      target: where.target,
      overallStatus: rollbackFailed ? "ROLLBACK_FAILED" : "ROLLBACK_SUCCEEDED",
      rollbackResults,
    };

    await saveRollbackResult({
      alertLogId: context.alertLogId,
      result: outcome,
    });

    return outcome;
  },
};
