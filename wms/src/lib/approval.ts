// 승인 토큰 — 운영자가 승인한 해결책의 단계만 SAM · node-action-agent 가 실행하도록 WMS 가 서명한다.
// (design/EXECUTION-PATH 5단계, 3-3)
//
// 형식: "v1.<payload>.<signature>"
//   payload   = JSON 을 base64url 로
//   signature = 문자열 "v1.<payload>" 의 UTF-8 바이트에 대한 Ed25519 서명을 base64url 로
//   검증하는 쪽은 받은 문자열을 그대로 다시 쓰므로 JSON 정규화가 필요 없다.
//
// payload = {
//   kind: "execute" | "rollback", alertId, alertLogId, cluster, iat, exp(발급 + 10분),
//   steps: { prechecks?: [id, command][], actions?: [...], rollback?: [...] }   ← 승인된 단계 목록
// }
// 검증하는 쪽(SAM · 에이전트)은 실행하려는 단계(id, command)가 이 목록에 그대로 있을 때만 실행한다.
// n8n 이 의미 없는 rollback 을 비우는 정리를 해도 "승인된 것의 일부"라 통과한다.
//
// 비밀키는 WMS 만 가진다: env WMS_APPROVAL_SIGNING_KEY = Ed25519 비밀키 PEM(PKCS#8) 을 base64 한 줄로(PEM 그대로도 받음).
// 없으면 서명하지 않는다(토큰 없이 예전처럼 전달) — SAM · 에이전트의 APPROVAL_MODE 가 off · log 인 동안은 동작이 같다.

import crypto from "node:crypto";

export type ApprovalKind = "execute" | "rollback";
export type ApprovalPhase = "prechecks" | "actions" | "rollback";
export type ApprovalSteps = Partial<Record<ApprovalPhase, [string, string][]>>;

const TTL_SECONDS = 600;
const ALL_PHASES: ApprovalPhase[] = ["prechecks", "actions", "rollback"];

let cachedKey: crypto.KeyObject | null | undefined;

function signingKey(): crypto.KeyObject | null {
  if (cachedKey !== undefined) return cachedKey;
  const raw = process.env.WMS_APPROVAL_SIGNING_KEY?.trim();
  if (!raw) {
    cachedKey = null;
    return cachedKey;
  }
  try {
    const pem = raw.includes("-----BEGIN") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const key = crypto.createPrivateKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error(`Ed25519 키가 아닙니다 (${key.asymmetricKeyType})`);
    }
    cachedKey = key;
  } catch (error) {
    console.error("WMS_APPROVAL_SIGNING_KEY 를 읽지 못해 승인 토큰을 서명하지 않습니다", error);
    cachedKey = null;
  }
  return cachedKey;
}

/** 해결책 JSON 에서 단계별 [id, command] 목록을 꺼낸다 (rollback.ts 의 cleanStep 과 같은 규칙). */
export function approvalSteps(plan: unknown, phases: ApprovalPhase[] = ALL_PHASES): ApprovalSteps {
  const source = plan && typeof plan === "object" ? (plan as Record<string, unknown>) : {};
  const steps: ApprovalSteps = {};
  for (const phase of phases) {
    const list = Array.isArray(source[phase]) ? (source[phase] as unknown[]) : [];
    steps[phase] = list
      .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
      .map((s) => [
        typeof s.id === "string" ? s.id : "",
        typeof s.command === "string" ? s.command : "",
      ]);
  }
  return steps;
}

/** 승인 토큰을 만든다. 서명 키가 없으면 null. */
export function signApproval(
  input: {
    kind: ApprovalKind;
    alertId: number;
    alertLogId: number | null;
    cluster: string | null;
    steps: ApprovalSteps;
  },
  now: number = Date.now(),
): string | null {
  const key = signingKey();
  if (!key) return null;
  const iat = Math.floor(now / 1000);
  const payload = {
    kind: input.kind,
    alertId: input.alertId,
    alertLogId: input.alertLogId,
    cluster: input.cluster,
    iat,
    exp: iat + TTL_SECONDS,
    steps: input.steps,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `v1.${body}`;
  const signature = crypto.sign(null, Buffer.from(signingInput, "utf8"), key).toString("base64url");
  return `${signingInput}.${signature}`;
}

/** 알람 labels(JSON 문자열)의 cluster 라벨. 없으면 null. */
export function clusterOf(labelsJson: string | null | undefined): string | null {
  if (!labelsJson) return null;
  try {
    const labels: unknown = JSON.parse(labelsJson);
    const value = labels && typeof labels === "object" ? (labels as Record<string, unknown>).cluster : null;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}
