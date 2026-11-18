import { config } from "./config";
import type { Step, StepExecutionResult } from "./schema";

/**
 * k8s · node 실행기가 같이 쓰는 단계 실행 규칙.
 * (실행 자체는 k8s → k8s-target.ts 의 apiserver 경로, node → node-agent.ts 의 에이전트 경로)
 */

export type StepPhase = "precheck" | "action" | "rollback";

/** 명령에서 노드 이름으로 치환되는 플레이스홀더 (k8s 전용) */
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
 * 실행 경로(조치용 토큰 · 에이전트)를 찾지 못해 실행하지 않은 단계들의 결과.
 * 단계마다 SKIPPED 와 이유를 남겨 WMS(롤백 결과 화면 등)에서 왜 실행되지 않았는지 보이게 한다.
 */
export function notExecutedResults(
  steps: Step[],
  targetHost: string,
  reason: string,
): StepExecutionResult[] {
  const now = new Date().toISOString();
  return steps.map((step) => ({
    id: step.id,
    description: step.description,
    command: step.command,
    status: "SKIPPED",
    targetHost,
    stdout: "",
    stderr: `실행하지 않음: ${reason}`,
    exitCode: 1,
    startedAt: now,
    finishedAt: now,
    durationSeconds: 0,
  }));
}
