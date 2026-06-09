import { config } from "../config";
import { logger } from "../logger";
import { saveExecutionResult, saveRollbackResult } from "../db";
import { parseNodeName, runStepOnMaster } from "../runner";
import type {
  ExecuteOutcome,
  OverallStatus,
  RollbackOutcome,
  RoutingRequest,
  StepExecutionResult,
} from "../schema";
import type { RollbackContext, SolutionExecutor } from "./types";

/**
 * k8s 타입 executor.
 *
 * "쿠버네티스 문제는 쿠버네티스 명령어로만 해결한다"는 전제에 따라,
 * AAM을 거치지 않고 k3s 마스터 노드에 SSH로 접속해 kubectl 명령을 직접 실행한다.
 */
export const k3sExecutor: SolutionExecutor = {
  solutionType: "k8s",

  async execute(request: RoutingRequest): Promise<ExecuteOutcome> {
    const master = config.k3s.masterHost;
    const startedAt = new Date().toISOString();

    // instance에서 문제 노드 이름을 파싱한다. 명령의 {{NODE}} 치환에 사용.
    const node = parseNodeName(request.instance);

    logger.info(
      {
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        master,
        node,
        dryRun: config.dryRun,
      },
      "SAM k8s execution started (delegated to k3s master)",
    );

    const precheckResults: StepExecutionResult[] = [];
    const actionResults: StepExecutionResult[] = [];
    const rollbackResults: StepExecutionResult[] = [];

    let overallStatus: OverallStatus = "SUCCESS";

    // prechecks
    for (const step of request.plan.prechecks) {
      const result = await runStepOnMaster(step, master, "precheck", node);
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
        const result = await runStepOnMaster(step, master, "action", node);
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
          const result = await runStepOnMaster(step, master, "rollback", node);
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
      target: master,
      overallStatus,
      precheckResults,
      actionResults,
      rollbackResults,
    };

    // alert_logs.result 에 solutionType/targetHost/node 포함하여 저장
    // (롤백 라우팅 복원 + 롤백 명령의 {{NODE}} 치환용)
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
        targetHost: master,
        node,
        dryRun: config.dryRun,
        startedAt,
        finishedAt: new Date().toISOString(),
      },
    });

    return outcome;
  },

  async rollback(context: RollbackContext): Promise<RollbackOutcome> {
    const master = config.k3s.masterHost;

    logger.info(
      {
        alertId: context.alertId,
        alertLogId: context.alertLogId,
        master,
        dryRun: config.dryRun,
        steps: context.rollback.length,
      },
      "SAM k8s rollback started (delegated to k3s master)",
    );

    const rollbackResults: StepExecutionResult[] = [];
    let rollbackFailed = false;

    // 모든 rollback 단계를 끝까지 실행한다. (한 스텝 실패해도 중단하지 않음)
    // SKIPPED는 실패로 보지 않고 FAILED만 실패로 집계한다.
    // {{NODE}} 치환은 DB에서 복원한 node(context.node)를 사용한다.
    for (const step of context.rollback) {
      const result = await runStepOnMaster(
        step,
        master,
        "rollback",
        context.node,
      );
      rollbackResults.push(result);
      if (result.status === "FAILED") {
        rollbackFailed = true;
      }
    }

    const outcome: RollbackOutcome = {
      solutionType: "k8s",
      target: master,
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
