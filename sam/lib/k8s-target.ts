import { config } from "./config";
import { findClusterMetadata, getAlertClusterScope } from "./db";
import {
  normalizeKubectlCommand,
  parseActionConn,
  withServerDryRun,
  type ActionConn,
} from "./k8s-access";
import { runKubectlCommand } from "./kubectl";
import { logger } from "./logger";
import { NODE_PLACEHOLDER, isAllowedCommand, type StepPhase } from "./runner";
import type { Step, StepExecutionResult } from "./schema";

/**
 * k8s 해결책을 실행할 곳 — 알람 클러스터의 조치용 토큰으로 apiserver 에 kubectl.
 * 토큰을 못 찾으면 ok: false 와 이유 (실행하지 않는다 — SSH 대체 경로는 6단계에서 없앴다).
 */
export type K8sTarget =
  | { ok: true; conn: ActionConn }
  | { ok: false; reason: string };

export type AlertActionConn =
  | { ok: true; conn: ActionConn; node: string | null }
  | { ok: false; reason: string };

/**
 * 알람의 cluster 라벨(+ 소유 계정)로 WMS 클러스터 접속정보를 찾아 조치용 토큰을 꺼낸다.
 * k8s apiserver 경로와 노드 에이전트 경로가 같이 쓴다. DB 오류 · 모호한 cluster 는 예외로 올린다.
 */
export async function loadAlertActionConn(
  alertId: number,
): Promise<AlertActionConn> {
  const scope = await getAlertClusterScope(alertId);
  if (!scope) return { ok: false, reason: `alert ${alertId} 없음` };
  if (!scope.cluster) return { ok: false, reason: "알람에 cluster 라벨 없음" };

  const metadata = await findClusterMetadata(scope.cluster, scope.ownerId);
  if (metadata === null) {
    return { ok: false, reason: `WMS 에 cluster '${scope.cluster}' 가 등록되지 않음` };
  }

  const parsed = parseActionConn(
    scope.cluster,
    metadata,
    config.k8sExec.secretKey,
  );
  if (!parsed.ok) {
    return { ok: false, reason: `cluster '${scope.cluster}': ${parsed.reason}` };
  }

  return { ok: true, conn: parsed.conn, node: scope.node };
}

/** 알람 클러스터의 조치용 토큰을 찾는다. 못 찾으면 이유를 남기고 ok: false. */
export async function resolveK8sTarget(alertId: number): Promise<K8sTarget> {
  const unavailable = (reason: string): K8sTarget => {
    logger.warn({ alertId, reason }, "k8s apiserver path unavailable — not executing");
    return { ok: false, reason: `조치용 토큰을 쓸 수 없음 — ${reason}` };
  };

  try {
    const loaded = await loadAlertActionConn(alertId);
    if (!loaded.ok) return unavailable(loaded.reason);
    return { ok: true, conn: loaded.conn };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return unavailable(`접속정보 조회 실패: ${message}`);
  }
}

/**
 * apiserver 경로에서 한 스텝을 실행한다.
 * {{NODE}} 치환 · 명령 통제 · DRY_RUN(precheck 만 실행) 규칙을 따르고 SAM 단계 결과 형식을 돌려준다.
 * 다른 점: "sudo kubectl" 은 "kubectl" 로 실행하고, K8S_SERVER_DRY_RUN=true 면 DRY_RUN 중 변경 명령을
 * --dry-run=server 로 apiserver 검증까지 받는다.
 */
export async function runStepViaApiserver(
  step: Step,
  conn: ActionConn,
  phase: StepPhase,
  node?: string | null,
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
      targetHost: conn.apiUrl,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      durationSeconds: (finished - started) / 1000,
      ...overrides,
    };
  };

  let command = step.command;
  if (command.includes(NODE_PLACEHOLDER)) {
    if (!node) {
      return finish({
        command: step.command,
        status: "FAILED",
        stdout: "",
        stderr: "Cannot resolve {{NODE}}: a valid instance hostname is required",
        exitCode: 1,
      });
    }
    command = command.replaceAll(NODE_PLACEHOLDER, node);
  }

  command = normalizeKubectlCommand(command);

  if (!isAllowedCommand(command)) {
    return finish({
      command,
      status: "SKIPPED",
      stdout: "",
      stderr: "Command is not allowed by SAM policy",
      exitCode: 1,
    });
  }

  let execCommand = command;
  let dryRunNote = "";

  if (config.dryRun && phase !== "precheck") {
    const serverDryRun = config.k8sExec.serverDryRun
      ? withServerDryRun(command)
      : null;

    if (!serverDryRun) {
      logger.info(
        { phase, apiUrl: conn.apiUrl, command },
        "DRY_RUN command skipped",
      );
      return finish({
        command,
        status: "SUCCESS",
        stdout: `[DRY_RUN][${phase}] skipped: ${command}`,
        stderr: "",
        exitCode: 0,
      });
    }

    execCommand = serverDryRun;
    dryRunNote = `[DRY_RUN][${phase}] apiserver 검증만 실행: ${execCommand}\n`;
  }

  const result = await runKubectlCommand(conn, execCommand);

  return finish({
    command,
    status: result.exitCode === 0 ? "SUCCESS" : "FAILED",
    stdout: dryRunNote + result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
  });
}
