import { config } from "./config";
import { ensureSudoKubectl } from "./k8s-access";
import { logger } from "./logger";
import { runSshCommand } from "./ssh";
import type { Step, StepExecutionResult } from "./schema";

export type StepPhase = "precheck" | "action" | "rollback";

/** 명령어에서 노드 이름으로 치환되는 플레이스홀더 (k8s 전용) */
export const NODE_PLACEHOLDER = "{{NODE}}";

/**
 * instance(또는 host)에서 k8s 노드 이름을 파싱한다.
 * - "host:port" 면 host 부분만 사용.
 * - 셸 주입 방지를 위해 [A-Za-z0-9._-] 만 허용하고, 아니면 null.
 */
export function parseNodeName(value: string | undefined | null): string | null {
  if (!value) return null;
  const host = value.split(":")[0].trim();
  return /^[A-Za-z0-9._-]+$/.test(host) ? host : null;
}

function isDangerousCommand(command: string): boolean {
  return config.command.dangerousPatterns.some((pattern) =>
    pattern.test(command),
  );
}

export function isAllowedCommand(command: string): boolean {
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

/**
 * k3s 마스터 노드에서 한 스텝(주로 kubectl)을 SSH로 실행한다.
 *
 * 명령에 {{NODE}} 가 있으면 node 인자(파싱된 노드 이름)로 치환한 뒤 실행한다.
 * (k8s 전용. 마스터에서 kubectl로 원격 노드를 지정하기 위함)
 */
export async function runStepOnMaster(
  step: Step,
  masterHost: string,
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
      targetHost: masterHost,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      durationSeconds: (finished - started) / 1000,
      ...overrides,
    };
  };

  // {{NODE}} 치환 (k8s 전용). 명령에 {{NODE}}가 있으면 노드 이름으로 치환한다.
  let command = step.command;
  if (command.includes(NODE_PLACEHOLDER)) {
    if (!node) {
      return finish({
        command: step.command,
        status: "FAILED",
        stdout: "",
        stderr:
          "Cannot resolve {{NODE}}: a valid instance hostname is required",
        exitCode: 1,
      });
    }
    command = command.replaceAll(NODE_PLACEHOLDER, node);
  }

  if (!isAllowedCommand(command)) {
    return finish({
      command,
      status: "SKIPPED",
      stdout: "",
      stderr: "Command is not allowed by SAM policy",
      exitCode: 1,
    });
  }

  if (config.dryRun && phase !== "precheck") {
    logger.info({ phase, masterHost, command }, "DRY_RUN command skipped");

    return finish({
      command,
      status: "SUCCESS",
      stdout: `[DRY_RUN][${phase}] skipped: ${command}`,
      stderr: "",
      exitCode: 0,
    });
  }

  // kubectl 권한 회피용 접두(K3S_COMMAND_PREFIX)가 있으면 실행 명령 앞에 붙인다.
  // sudo 없는 kubectl 은 sudo kubectl 로 실행한다(해결책 작성 규칙에서 sudo 를 뺀 뒤에도 SSH 경로 유지).
  // 결과/DB에는 (치환된) 명령을 기록하고, 실행만 접두 · sudo 를 적용한다.
  const prefix = config.k3s.commandPrefix;
  const masterCommand = ensureSudoKubectl(command);
  const execCommand = prefix ? `${prefix} ${masterCommand}` : masterCommand;

  const sshResult = await runSshCommand({
    host: masterHost,
    command: execCommand,
  });

  return finish({
    command,
    status: sshResult.exitCode === 0 ? "SUCCESS" : "FAILED",
    stdout: sshResult.stdout,
    stderr: sshResult.stderr,
    exitCode: sshResult.exitCode,
  });
}
