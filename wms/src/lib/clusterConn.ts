// cluster 종류 Node 의 metadata(JSON 문자열)에 접속정보를 보관/복원하는 헬퍼.
//
// 스키마 변경 없이 기존 Node.metadata 자유 JSON 필드를 재사용한다. 모양:
//   {
//     "conn": { "apiUrl": "...", "ca": "...", "insecure": false, "tokenEnc": "v1:...", "actionTokenEnc": "v1:..." },
//     "lastSyncAt": "2026-06-09T..."
//   }
// 토큰은 평문으로 절대 저장하지 않고 crypto.encryptSecret 으로 암호화한 tokenEnc / actionTokenEnc 만 둔다.
//   - tokenEnc       : 조회 토큰 (읽기 전용 SA) — MCP 서버 조회, WMS 자동 불러오기·동기화
//   - actionTokenEnc : 조치 토큰 (sam-actor SA, infra/rbac/sam-actor-rbac.yaml) — SAM 이 승인된 해결책을 실행할 때만 쓴다
//
// auto-import / 재동기화로 만들어진 host/deployment Node 는 metadata 에 {"source":"cluster-sync"} 를 달아
// 재동기화가 "사라진 노드"를 정리할 때 수동 등록 노드를 건드리지 않도록 구분한다.

import { encryptSecret, decryptSecret } from "./crypto";
import type { K8sConfig } from "./k8s";

export type StoredConn = {
  // Kubernetes 는 선택이다. K8s 클러스터가 아닌 대상(예: docker compose 인프라)은
  // apiUrl/tokenEnc 없이 prometheus/loki 만 가질 수 있다.
  apiUrl?: string;
  ca?: string;
  insecure?: boolean;
  tokenEnc?: string;
  // 조치 전용 토큰 암호문 (선택). 없으면 SAM 은 이 대상의 쿠버네티스·노드 해결책을 실행하지 않는다.
  actionTokenEnc?: string;
  // 고객사별 관측 backend 접속정보 (선택). MCP 서버가 cluster 인자로 이 노드를 찾아
  // 복호화해서 해당 고객사의 Prometheus/Loki 에 접근한다. 비밀번호는 passwordEnc 로만 저장.
  prometheus?: { url: string; username?: string; passwordEnc?: string };
  loki?: { url: string; orgId?: string; username?: string; passwordEnc?: string };
};

// mergeStoredConn 에 넘기는 평문 패치.
//   - 필드 undefined  → 변경 없음(기존 유지)
//   - backend 가 null → 그 backend 제거
//   - 시크릿(token/password)은 새 평문이 있을 때만 교체, 비어 있으면 기존 암호문 유지
export type ConnPatch = {
  k8s?: {
    apiUrl?: string;
    token?: string;
    actionToken?: string;
    ca?: string;
    insecure?: boolean;
  } | null;
  prometheus?: { url?: string; username?: string; password?: string } | null;
  loki?: { url?: string; orgId?: string; username?: string; password?: string } | null;
};

type NodeMeta = {
  conn?: StoredConn;
  lastSyncAt?: string;
  source?: string;
};

// auto-import / 재동기화가 만든 노드 표식. 이 표식이 붙은 노드만 재동기화가 정리(삭제)한다.
export const SYNC_SOURCE = "cluster-sync";
export const SYNC_SOURCE_META = JSON.stringify({ source: SYNC_SOURCE });

export function parseMeta(raw: string | null | undefined): NodeMeta {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as NodeMeta) : {};
  } catch {
    return {};
  }
}

// 클러스터에 사용 가능한 접속정보(암호화 토큰 포함)가 저장돼 있는지.
export function hasStoredConn(raw: string | null | undefined): boolean {
  const m = parseMeta(raw);
  return !!(m.conn && m.conn.tokenEnc && m.conn.apiUrl);
}

export function isSyncSource(raw: string | null | undefined): boolean {
  return parseMeta(raw).source === SYNC_SOURCE;
}

// 평문 패치(token/password 포함)를 기존 metadata 의 conn 에 "병합"한 새 JSON 문자열을 돌려준다.
// 시크릿은 새 평문이 올 때만 재암호화하고, 비어 있으면 기존 암호문을 보존한다(편집 UX 핵심).
// backend 를 null 로 주면 제거, undefined(미제공)면 기존 유지.
export function mergeStoredConn(
  prevRaw: string | null | undefined,
  patch: ConnPatch,
): string {
  const m = parseMeta(prevRaw);
  const next: StoredConn = { ...(m.conn ?? {}) };

  // ── Kubernetes ──
  if (patch.k8s === null) {
    delete next.apiUrl;
    delete next.ca;
    delete next.insecure;
    delete next.tokenEnc;
    delete next.actionTokenEnc;
  } else if (patch.k8s) {
    const k = patch.k8s;
    if (k.apiUrl !== undefined) next.apiUrl = k.apiUrl.trim() || undefined;
    if (k.ca !== undefined) next.ca = k.ca.trim() || undefined;
    if (k.insecure !== undefined) next.insecure = !!k.insecure;
    if (k.token) next.tokenEnc = encryptSecret(k.token); // 새 토큰 있을 때만 교체
    if (k.actionToken) next.actionTokenEnc = encryptSecret(k.actionToken); // 조치 토큰도 같은 규칙
  }

  // ── Prometheus ──
  if (patch.prometheus === null) {
    delete next.prometheus;
  } else if (patch.prometheus) {
    const p = patch.prometheus;
    const cur = next.prometheus;
    const url = p.url !== undefined ? p.url.trim() : cur?.url;
    if (!url) {
      delete next.prometheus; // url 비우면 제거
    } else {
      next.prometheus = {
        url,
        username: p.username !== undefined ? p.username.trim() || undefined : cur?.username,
        passwordEnc: p.password ? encryptSecret(p.password) : cur?.passwordEnc,
      };
    }
  }

  // ── Loki ──
  if (patch.loki === null) {
    delete next.loki;
  } else if (patch.loki) {
    const l = patch.loki;
    const cur = next.loki;
    const url = l.url !== undefined ? l.url.trim() : cur?.url;
    if (!url) {
      delete next.loki;
    } else {
      next.loki = {
        url,
        orgId: l.orgId !== undefined ? l.orgId.trim() || undefined : cur?.orgId,
        username: l.username !== undefined ? l.username.trim() || undefined : cur?.username,
        passwordEnc: l.password ? encryptSecret(l.password) : cur?.passwordEnc,
      };
    }
  }

  m.conn = next;
  return JSON.stringify(m);
}

// 클러스터 자동 가져오기(discover) 경로용 — K8s 접속정보가 항상 있고, prometheus/loki 는 선택.
// mergeStoredConn 위에 얹어 동일한 병합/시크릿 보존 규칙을 따른다.
export function withStoredConn(
  conn: {
    apiUrl: string;
    token: string;
    ca?: string;
    insecure?: boolean;
    prometheus?: { url: string; username?: string; password?: string };
    loki?: { url: string; orgId?: string; username?: string; password?: string };
  },
  prevRaw: string | null | undefined,
): string {
  return mergeStoredConn(prevRaw, {
    k8s: { apiUrl: conn.apiUrl, token: conn.token, ca: conn.ca, insecure: conn.insecure },
    prometheus: conn.prometheus,
    loki: conn.loki,
  });
}

// 화면 프리필용 안전 요약 — 시크릿(token/password)은 절대 노출하지 않고 보유 여부만 알린다.
export type ConnInfo = {
  k8s: {
    apiUrl: string;
    insecure: boolean;
    hasCa: boolean;
    hasToken: boolean;
    hasActionToken: boolean;
  } | null;
  prometheus: { url: string; username?: string; hasPassword: boolean } | null;
  loki: { url: string; orgId?: string; username?: string; hasPassword: boolean } | null;
};

export function readConnInfo(raw: string | null | undefined): ConnInfo {
  const c = parseMeta(raw).conn;
  return {
    k8s:
      c?.apiUrl && c?.tokenEnc
        ? {
            apiUrl: c.apiUrl,
            insecure: !!c.insecure,
            hasCa: !!c.ca,
            hasToken: true,
            hasActionToken: !!c.actionTokenEnc,
          }
        : null,
    prometheus: c?.prometheus?.url
      ? { url: c.prometheus.url, username: c.prometheus.username, hasPassword: !!c.prometheus.passwordEnc }
      : null,
    loki: c?.loki?.url
      ? { url: c.loki.url, orgId: c.loki.orgId, username: c.loki.username, hasPassword: !!c.loki.passwordEnc }
      : null,
  };
}

// metadata 에서 K8sConfig 를 복원한다. 저장된 conn 이 없으면 null.
export function readK8sConfig(raw: string | null | undefined): K8sConfig | null {
  const m = parseMeta(raw);
  if (!m.conn || !m.conn.tokenEnc || !m.conn.apiUrl) return null;
  return {
    apiUrl: m.conn.apiUrl,
    token: decryptSecret(m.conn.tokenEnc),
    ca: m.conn.ca,
    insecure: m.conn.insecure,
  };
}

// lastSyncAt 만 현재 시각으로 갱신한 새 metadata JSON 문자열.
export function withLastSync(raw: string | null | undefined): string {
  const m = parseMeta(raw);
  m.lastSyncAt = new Date().toISOString();
  return JSON.stringify(m);
}

export function getLastSyncAt(raw: string | null | undefined): string | null {
  return parseMeta(raw).lastSyncAt ?? null;
}

// 요청 body 에서 평문 ConnPatch 를 안전하게 추출 (API 라우트 공용).
//   - 키 미제공      → 변경 없음
//   - 키가 null      → 그 backend 제거
//   - 객체           → 해당 backend 병합
export function toConnPatch(b: Record<string, unknown>): ConnPatch {
  const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const patch: ConnPatch = {};

  const k = b.k8s as Record<string, unknown> | null | undefined;
  if (k === null) patch.k8s = null;
  else if (k && typeof k === "object") {
    patch.k8s = {
      apiUrl: t(k.apiUrl) || undefined,
      token: t(k.token) || undefined,
      actionToken: t(k.actionToken) || undefined,
      ca: t(k.ca) || undefined,
      insecure: k.insecure === true,
    };
  }

  const p = b.prometheus as Record<string, unknown> | null | undefined;
  if (p === null) patch.prometheus = null;
  else if (p && typeof p === "object") {
    patch.prometheus = {
      url: t(p.url) || undefined,
      username: t(p.username) || undefined,
      password: t(p.password) || undefined,
    };
  }

  const l = b.loki as Record<string, unknown> | null | undefined;
  if (l === null) patch.loki = null;
  else if (l && typeof l === "object") {
    patch.loki = {
      url: t(l.url) || undefined,
      orgId: t(l.orgId) || undefined,
      username: t(l.username) || undefined,
      password: t(l.password) || undefined,
    };
  }
  return patch;
}
