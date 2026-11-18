import { config } from "../config";
import { logger } from "../logger";
import { saveExecutionResult, saveRollbackResult } from "../db";
import { resolveK8sTarget, runStepViaApiserver } from "../k8s-target";
import { notExecutedResults, parseNodeName } from "../runner";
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
 * "쿠버네티스 문제는 쿠버네티스 명령어로만 해결한다"는 전제에 따라, 알람 클러스터의 조치용 토큰(sam-actor)으로
 * SAM 안에서 kubectl 을 실행해 apiserver 를 직접 호출한다 (design/EXECUTION-PATH).
 * 조치용 토큰을 못 찾으면 실행하지 않고, 단계마다 SKIPPED 와 이유를 남긴다.
 */
export const k3sExecutor: SolutionExecutor = {
  solutionType: "k8s",

  async execute(request: RoutingRequest): Promise<ExecuteOutcome> {
    const startedAt = new Date().toISOString();
    const target = await resolveK8sTarget(request.alertId);

    // instance에서 문제 노드 이름을 파싱한다. 명령의 {{NODE}} 치환에 사용.
    const node = parseNodeName(request.instance);

    logger.info(
      {
        alertId: request.alertId,
        alertLogId: request.alertLogId,
        target: target.ok ? target.conn.apiUrl : null,
        cluster: target.ok ? target.conn.cluster : null,
        node,
        dryRun: config.dryRun,
      },
      "SAM k8s execution started",
    );

    const precheckResults: StepExecutionResult[] = [];
    const actionResults: StepExecutionResult[] = [];
    const rollbackResults: StepExecutionResult[] = [];

    let overallStatus: OverallStatus = "SUCCESS";

    if (!target.ok) {
      precheckResults.push(...notExecutedResults(request.plan.prechecks, "", target.reason));
      actionResults.push(...notExecutedResults(request.plan.actions, "", target.reason));
      overallStatus = "FAILED";
    } else {
      // prechecks
      for (const step of request.plan.prechecks) {
        const result = await runStepViaApiserver(step, target.conn, "precheck", node);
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
          const result = await runStepViaApiserver(step, target.conn, "action", node);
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
            const result = await runStepViaApiserver(step, target.conn, "rollback", node);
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
    }

    const targetLabel = target.ok ? target.conn.apiUrl : "";
    const outcome: ExecuteOutcome = {
      solutionType: "k8s",
      target: targetLabel,
      overallStatus,
      precheckResults,
      actionResults,
      rollbackResults,
    };

    // alert_logs.result 에 solutionType/targetHost/node 포함하여 저장
    // (롤백 라우팅 복원 + 롤백 명령의 {{NODE}} 치환용).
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
        targetHost: targetLabel,
        execPath: "apiserver",
        ...(target.ok ? { cluster: target.conn.cluster } : { error: target.reason }),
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

    logger.info(
      {
        alertId: context.alertId,
        alertLogId: context.alertLogId,
        target: target.ok ? target.conn.apiUrl : null,
        dryRun: config.dryRun,
        steps: context.rollback.length,
      },
      "SAM k8s rollback started",
    );

    const rollbackResults: StepExecutionResult[] = [];
    let rollbackFailed = false;

    if (!target.ok) {
      rollbackResults.push(...notExecutedResults(context.rollback, "", target.reason));
      rollbackFailed = true;
    } else {
      // 모든 rollback 단계를 끝까지 실행한다. (한 스텝 실패해도 중단하지 않음)
      // SKIPPED는 실패로 보지 않고 FAILED만 실패로 집계한다.
      // {{NODE}} 치환은 DB에서 복원한 node(context.node)를 사용한다.
      for (const step of context.rollback) {
        const result = await runStepViaApiserver(step, target.conn, "rollback", context.node);
        rollbackResults.push(result);
        if (result.status === "FAILED") {
          rollbackFailed = true;
        }
      }
    }

    const outcome: RollbackOutcome = {
      solutionType: "k8s",
      target: target.ok ? target.conn.apiUrl : "",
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
