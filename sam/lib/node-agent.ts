import { config } from "./config";
import {
  K8S_NAME,
  agentRunPath,
  parseAgentResponse,
  selectAgentPod,
  type ActionConn,
} from "./k8s-access";
import { loadAlertActionConn } from "./k8s-target";
import { runKubectlCommand } from "./kubectl";
import { logger } from "./logger";
import { isAllowedCommand, type StepPhase } from "./runner";
import type { Step, StepExecutionResult } from "./schema";

/**
 * node 해결책을 실행할 경로.
 *  - ssh: 지금처럼 대상 노드에 SSH (note 가 있으면 에이전트 경로를 못 쓴 이유)
 *  - agent: 조치용 토큰으로 apiserver pods/proxy 를 거쳐 그 노드의 node-action-agent
 */
export type NodeTarget =
  | { via: "ssh"; note?: string }
  | { via: "agent"; conn: ActionConn; pod: string; nodeName: string };

export type AgentNodeTarget = Extract<NodeTarget, { via: "agent" }>;

/**
 * NODE_EXEC_MODE=agent 이고, 알람 클러스터에 조치용 토큰이 있고, 대상 노드에 준비된 에이전트 파드가 있을 때만
 * 에이전트 경로를 고른다. 그 밖에는 모두 지금의 SSH 경로 — 새 경로가 준비되지 않았다고 조치가 멈추지 않게.
 */
export async function resolveNodeTarget(
  alertId: number,
  targetHost: string,
): Promise<NodeTarget> {
  if (config.nodeExec.mode !== "agent") {
    return { via: "ssh" };
  }

  const fallback = (reason: string): NodeTarget => {
    logger.warn(
      { alertId, targetHost, reason },
      "node agent path unavailable — running this request over SSH",
    );
    return { via: "ssh", note: `에이전트 경로를 쓰지 못해 SSH 로 실행: ${reason}` };
  };

  const namespace = config.nodeExec.agentNamespace;
  if (!K8S_NAME.test(namespace)) {
    return fallback(`NODE_AGENT_NAMESPACE 값이 올바르지 않음: ${namespace}`);
  }

  try {
    const loaded = await loadAlertActionConn(alertId);
    if (!loaded.ok) return fallback(loaded.reason);

    const listed = await runKubectlCommand(
      loaded.conn,
      `kubectl -n ${namespace} get pods -l app=node-action-agent -o json`,
      { timeoutMs: 30000 },
    );
    if (listed.exitCode !== 0) {
      const detail = (listed.stderr || listed.stdout).trim().slice(0, 300);
      return fallback(`에이전트 파드 조회 실패: ${detail}`);
    }

    let podList: unknown;
    try {
      podList = JSON.parse(listed.stdout);
    } catch {
      return fallback("에이전트 파드 목록을 읽지 못함");
    }

    const hints = [loaded.node, targetHost];
    const pod = selectAgentPod(podList, hints);
    if (!pod) {
      const where = hints.filter(Boolean).join(" / ");
      return fallback(`노드 '${where}' 에서 준비된 에이전트 파드를 찾지 못함`);
    }

    return { via: "agent", conn: loaded.conn, pod: pod.name, nodeName: pod.nodeName };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fallback(`에이전트 조회 실패: ${message}`);
  }
}

/**
 * 에이전트 경로에서 한 스텝을 실행한다.
 * SSH 실행기의 runStep 과 같은 규칙(명령 통제 · DRY_RUN 은 precheck 만 실행)을 따르고 같은 결과 형식을 돌려준다.
 * 요청 본문(조치용 토큰 포함)은 kubectl 의 stdin 으로만 넘긴다.
 */
export async function runStepViaAgent(
  step: Step,
  target: AgentNodeTarget,
  targetHost: string,
  phase: StepPhase,
  approval: string | null = null,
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
    logger.info(
      { phase, targetHost, agentPod: target.pod, command: step.command },
      "DRY_RUN command skipped",
    );
    return finish({
      command: step.command,
      status: "SUCCESS",
      stdout: `[DRY_RUN][${phase}] skipped: ${step.command}`,
      stderr: "",
      exitCode: 0,
    });
  }

  const timeoutSec = Math.max(1, Math.ceil(config.nodeExec.commandTimeoutMs / 1000));

  let path: string;
  try {
    path = agentRunPath(config.nodeExec.agentNamespace, target.pod, config.nodeExec.agentPort);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish({
      command: step.command,
      status: "FAILED",
      stdout: "",
      stderr: `에이전트 경로를 만들지 못함: ${message}`,
      exitCode: 1,
    });
  }

  const response = await runKubectlCommand(
    target.conn,
    `kubectl create --raw '${path}' -f -`,
    {
      input: JSON.stringify({
        token: target.conn.token,
        command: step.command,
        phase,
        timeoutSec,
        // 승인 토큰 확인용 (에이전트의 APPROVAL_MODE 가 정한다): 이 단계가 승인 목록에 있는지 본다
        stepId: step.id,
        ...(approval ? { approval } : {}),
      }),
      // 에이전트 쪽 상한 + apiserver 왕복 여유
      timeoutMs: timeoutSec * 1000 + 30000,
    },
  );

  if (response.exitCode !== 0) {
    const detail = (response.stderr || response.stdout).trim();
    return finish({
      command: step.command,
      status: "FAILED",
      stdout: "",
      stderr: `에이전트 호출 실패(${target.pod}): ${detail}`,
      exitCode: response.exitCode,
    });
  }

  const parsed = parseAgentResponse(response.stdout);
  if (!parsed.ok) {
    return finish({
      command: step.command,
      status: "FAILED",
      stdout: "",
      stderr: parsed.reason,
      exitCode: 1,
    });
  }

  return finish({
    command: step.command,
    status: parsed.result.status,
    stdout: parsed.result.stdout,
    stderr: parsed.result.stderr,
    exitCode: parsed.result.exitCode,
  });
}
