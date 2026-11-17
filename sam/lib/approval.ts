import crypto from "node:crypto";
import { config } from "./config";
import { logger } from "./logger";
import type { Step } from "./schema";

/**
 * 승인 토큰 확인 (design/EXECUTION-PATH 5단계).
 *
 * WMS(wms/src/lib/approval.ts)가 승인 · 롤백 때 Ed25519 로 서명한 "v1.<payload>.<signature>" 를 확인한다.
 *  - 서명은 문자열 "v1.<payload>" 의 UTF-8 바이트에 대한 것 → 받은 그대로 검증 (JSON 정규화 불필요)
 *  - payload.steps 에 실행하려는 단계의 [id, command] 가 그대로 있어야 한다
 *    (n8n 이 의미 없는 rollback 을 비우는 정리를 해도 승인된 것의 일부라 통과)
 *  - 만료 10분 (시계 차이 60초 허용). 만료 안에서 같은 토큰을 다시 쓰는 것은 막지 않는다
 */

export type ApprovalKind = "execute" | "rollback";
export type ApprovalPhase = "prechecks" | "actions" | "rollback";

export type ApprovalPayload = {
  kind: ApprovalKind;
  alertId: number;
  alertLogId: number | null;
  cluster: string | null;
  iat: number;
  exp: number;
  steps: Partial<Record<ApprovalPhase, [string, string][]>>;
};

export type ApprovalCheck = { ok: true; payload: ApprovalPayload } | { ok: false; reason: string };

const CLOCK_SKEW_SECONDS = 60;

let cachedKey: { raw: string; key: crypto.KeyObject | null } | null = null;

function publicKey(): crypto.KeyObject | null {
  const raw = config.approval.publicKey.trim();
  if (cachedKey?.raw === raw) return cachedKey.key;
  let key: crypto.KeyObject | null = null;
  if (raw) {
    try {
      const pem = raw.includes("-----BEGIN") ? raw : Buffer.from(raw, "base64").toString("utf8");
      const parsed = crypto.createPublicKey(pem);
      key = parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    } catch {
      key = null;
    }
  }
  cachedKey = { raw, key };
  return key;
}

const fail = (reason: string): ApprovalCheck => ({ ok: false, reason });

/** 토큰의 형식 · 서명 · 만료를 확인하고 payload 를 돌려준다. */
export function verifyApprovalToken(
  token: string | null | undefined,
  now: number = Date.now(),
): ApprovalCheck {
  if (!token) return fail("승인 토큰 없음");
  const key = publicKey();
  if (!key) return fail("WMS_APPROVAL_PUBLIC_KEY 가 없거나 Ed25519 공개키가 아님");

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return fail("승인 토큰 형식이 다름");

  let signed = false;
  try {
    signed = crypto.verify(
      null,
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
      key,
      Buffer.from(parts[2], "base64url"),
    );
  } catch {
    signed = false;
  }
  if (!signed) return fail("서명이 맞지 않음");

  let payload: ApprovalPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return fail("승인 토큰 내용을 읽지 못함");
  }
  if (
    !payload ||
    (payload.kind !== "execute" && payload.kind !== "rollback") ||
    typeof payload.alertId !== "number" ||
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number" ||
    !payload.steps ||
    typeof payload.steps !== "object"
  ) {
    return fail("승인 토큰 내용 형식이 다름");
  }

  const nowSec = Math.floor(now / 1000);
  if (payload.exp + CLOCK_SKEW_SECONDS < nowSec) return fail("승인 토큰 만료");
  if (payload.iat - CLOCK_SKEW_SECONDS > nowSec) return fail("승인 토큰 발급 시각이 미래");

  return { ok: true, payload };
}

/** 이 단계(phase, id, command)가 승인 목록에 그대로 있는가 */
export function isStepApproved(
  payload: ApprovalPayload,
  phase: ApprovalPhase,
  id: string,
  command: string,
): boolean {
  const list = payload.steps[phase];
  return Array.isArray(list) && list.some((s) => Array.isArray(s) && s[0] === id && s[1] === command);
}

/** 요청 전체가 토큰과 맞는지: 종류 · alertId · alertLogId · 실행할 모든 단계 */
export function checkRequestApproval(
  kind: ApprovalKind,
  token: string | null | undefined,
  request: {
    alertId: number;
    alertLogId?: number | null;
    phases: Partial<Record<ApprovalPhase, Step[]>>;
  },
  now: number = Date.now(),
): ApprovalCheck {
  const verified = verifyApprovalToken(token, now);
  if (!verified.ok) return verified;
  const { payload } = verified;

  if (payload.kind !== kind) return fail(`토큰 종류가 다름 (${kind} 요청에 ${payload.kind} 토큰)`);
  if (payload.alertId !== request.alertId) return fail("토큰의 alertId 가 요청과 다름");
  if (
    request.alertLogId != null &&
    payload.alertLogId != null &&
    payload.alertLogId !== request.alertLogId
  ) {
    return fail("토큰의 alertLogId 가 요청과 다름");
  }

  for (const [phase, steps] of Object.entries(request.phases) as [ApprovalPhase, Step[]][]) {
    for (const step of steps ?? []) {
      if (!isStepApproved(payload, phase, step.id, step.command)) {
        return fail(`승인되지 않은 단계: ${phase}/${step.id}`);
      }
    }
  }
  return verified;
}

/**
 * APPROVAL_MODE 에 따라 실행을 허용할지 정한다.
 *  off → 확인 안 함 · log → 확인 결과만 기록하고 허용 · enforce → 실패면 거절
 */
export function gateApproval(
  kind: ApprovalKind,
  token: string | null | undefined,
  request: {
    alertId: number;
    alertLogId?: number | null;
    phases: Partial<Record<ApprovalPhase, Step[]>>;
  },
): { allowed: true } | { allowed: false; reason: string } {
  const mode = config.approval.mode;
  if (mode === "off") return { allowed: true };

  const result = checkRequestApproval(kind, token, request);
  const where = { kind, alertId: request.alertId, alertLogId: request.alertLogId, mode };
  if (result.ok) {
    logger.info(where, "approval token verified");
    return { allowed: true };
  }
  if (mode === "log") {
    logger.warn({ ...where, reason: result.reason }, "approval token check failed (log mode — continuing)");
    return { allowed: true };
  }
  logger.error({ ...where, reason: result.reason }, "approval token check failed — request rejected");
  return { allowed: false, reason: result.reason };
}
