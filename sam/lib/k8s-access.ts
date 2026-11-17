import crypto from "node:crypto";

/**
 * k8s 해결책 apiserver 경로(K8S_EXEC_MODE=apiserver)에서 쓰는 순수 함수 모음.
 * DB · 설정 · 로거에 의존하지 않아 단독으로 시험할 수 있다.
 *
 *  - WMS 클러스터 접속정보(nodes.metadata.conn)의 조치용 토큰 복호화
 *    (wms/src/lib/crypto.ts · mcp_server/common/cluster_conn.py 와 같은 키 · 형식)
 *  - 임시 kubeconfig 렌더링 (mcp_server/k8s_mcp/kubeconfig.py 와 같은 모양)
 *  - 해결책 명령 정리("sudo kubectl" → "kubectl")와 DRY_RUN 서버 검증용 변환
 */

/** WMS 클러스터 접속정보 중 SAM 조치에 쓰는 부분 */
export type ActionConn = {
  cluster: string;
  apiUrl: string;
  token: string;
  ca: string | null;
  insecure: boolean;
};

const SALT = "wms-cluster-conn-v1";
let cachedKey: { secret: string; key: Buffer } | null = null;

function deriveKey(secret: string): Buffer {
  if (!secret || secret.length < 16) {
    throw new Error(
      "CLUSTER_SECRET_KEY(또는 AUTH_SECRET)가 없거나 너무 짧습니다 — WMS 와 같은 값을 SAM 에도 넣어야 합니다",
    );
  }
  if (cachedKey?.secret === secret) return cachedKey.key;
  const key = crypto.scryptSync(secret, SALT, 32);
  cachedKey = { secret, key };
  return key;
}

/** WMS encryptSecret 이 만든 "v1:<iv b64>:<tag b64>:<ciphertext b64>" 를 복호화한다. */
export function decryptSecret(enc: string, secret: string): string {
  const parts = enc.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("invalid_ciphertext_format");
  }
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ct = Buffer.from(parts[3], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(secret), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

export type ParseActionConnResult =
  | { ok: true; conn: ActionConn }
  | { ok: false; reason: string };

/**
 * cluster 노드 metadata(JSON 문자열)에서 조치용 접속정보를 꺼낸다.
 * 조치용 토큰(conn.actionTokenEnc)만 쓴다 — 조회용 토큰(tokenEnc)은 MCP 전용 읽기 권한이라 쓰지 않는다.
 */
export function parseActionConn(
  cluster: string,
  metadataRaw: string | null,
  secret: string,
): ParseActionConnResult {
  let meta: unknown = null;
  try {
    meta = metadataRaw ? JSON.parse(metadataRaw) : null;
  } catch {
    meta = null;
  }

  const rawConn =
    meta && typeof meta === "object" ? (meta as { conn?: unknown }).conn : null;
  if (!rawConn || typeof rawConn !== "object") {
    return { ok: false, reason: "접속정보 없음" };
  }
  const c = rawConn as Record<string, unknown>;

  const apiUrl = typeof c.apiUrl === "string" ? c.apiUrl.trim() : "";
  if (!apiUrl) return { ok: false, reason: "apiserver 주소 없음" };

  const enc = typeof c.actionTokenEnc === "string" ? c.actionTokenEnc : "";
  if (!enc) return { ok: false, reason: "조치용 토큰 미등록" };

  let token: string;
  try {
    token = decryptSecret(enc, secret).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `조치용 토큰 복호화 실패(${message}) — SAM 의 CLUSTER_SECRET_KEY 가 WMS 와 같은지 확인`,
    };
  }
  if (!token) return { ok: false, reason: "조치용 토큰이 비어 있음" };

  const ca = typeof c.ca === "string" && c.ca.trim() ? c.ca : null;
  return {
    ok: true,
    conn: { cluster, apiUrl, token, ca, insecure: c.insecure === true },
  };
}

/**
 * certificate-authority-data 는 base64(PEM) 이어야 한다.
 * WMS 는 PEM 과 base64(PEM) 어느 쪽으로 붙여넣어도 저장하므로 둘 다 받는다.
 */
function caToBase64(ca: string): string {
  const text = ca.trim();
  if (text.startsWith("-----BEGIN")) {
    return Buffer.from(text, "utf8").toString("base64");
  }
  return text.replace(/\s+/g, "");
}

/** 임시 kubeconfig YAML. 문자열 값은 JSON(=YAML 큰따옴표) 으로 감싸 특수문자에 안전하게 둔다. */
export function renderKubeconfig(conn: ActionConn): string {
  const tls =
    conn.insecure || !conn.ca
      ? "      insecure-skip-tls-verify: true"
      : `      certificate-authority-data: ${caToBase64(conn.ca)}`;

  return [
    "apiVersion: v1",
    "kind: Config",
    "clusters:",
    "  - name: target",
    "    cluster:",
    `      server: ${JSON.stringify(conn.apiUrl)}`,
    tls,
    "contexts:",
    "  - name: sam-actor",
    "    context:",
    "      cluster: target",
    "      user: sam-actor",
    "current-context: sam-actor",
    "users:",
    "  - name: sam-actor",
    "    user:",
    `      token: ${JSON.stringify(conn.token)}`,
    "",
  ].join("\n");
}

/**
 * apiserver 경로에서는 kubectl 을 SAM 안에서 실행하므로 마스터 전용 표기를 걷어낸다.
 *  - "sudo kubectl" → "kubectl" (SAM 컨테이너에는 sudo 가 없고 권한은 조치용 토큰의 RBAC 가 정한다)
 *  - "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl" → "kubectl" (임시 kubeconfig 를 덮어쓰지 않게)
 */
export function normalizeKubectlCommand(command: string): string {
  return command
    .replace(/\bsudo\s+(?:-[A-Za-z]+\s+)*(?=kubectl\b)/g, "")
    .replace(/\bKUBECONFIG=\S+\s+(?=kubectl\b)/g, "");
}

/**
 * SSH(마스터) 경로 호환: 명령 첫머리의 sudo 없는 "kubectl" 을 "sudo kubectl" 로 실행한다.
 * 마스터의 k3s kubeconfig(/etc/rancher/k3s/k3s.yaml)는 root 만 읽을 수 있어서, 해결책 작성 규칙이
 * sudo 를 빼도(3단계) K8S_EXEC_MODE=ssh 나 SSH 대체 실행이 지금처럼 동작하게 하기 위함이다.
 * 이미 "sudo kubectl" 인 명령과, 명령 첫머리가 아닌 kubectl(예: echo kubectl)은 그대로 둔다.
 */
export function ensureSudoKubectl(command: string): string {
  return command.replace(/(^|[;&|(\n]\s*)kubectl\b/g, "$1sudo kubectl");
}

// --dry-run=server 를 받는 변경 명령
const MUTATING_VERBS = new Set([
  "apply",
  "create",
  "replace",
  "patch",
  "delete",
  "scale",
  "autoscale",
  "annotate",
  "label",
  "set",
  "taint",
  "cordon",
  "uncordon",
  "drain",
  "expose",
  "run",
]);
const MUTATING_ROLLOUT = new Set(["restart", "undo", "pause", "resume"]);
// kubectl 전역 플래그 중 값을 다음 토큰으로 받는 것
const FLAGS_WITH_VALUE = new Set([
  "-n",
  "--namespace",
  "--context",
  "--cluster",
  "--user",
  "-s",
  "--server",
  "--kubeconfig",
  "--request-timeout",
  "--as",
  "--as-group",
  "--token",
  "--cache-dir",
  "-v",
  "--v",
]);

/**
 * DRY_RUN 서버 검증(K8S_SERVER_DRY_RUN=true)용.
 * 단일 kubectl 변경 명령이면 --dry-run=server 를 붙인 명령을, 그 밖에는 null 을 돌려준다
 * (null 이면 호출자는 지금처럼 건너뛴다).
 *  - 파이프 · ; · && · 리다이렉션 · $ · ` · 줄바꿈이 섞인 명령은 안전하게 붙일 수 없어 null
 *  - 이미 --dry-run=server|client 가 있으면 그대로(이미 검증 실행), 다른 --dry-run 값이면 null
 */
export function withServerDryRun(command: string): string | null {
  const cmd = command.trim();
  if (/[|;&<>`$\n\\]/.test(cmd)) return null;

  const tokens = cmd.split(/\s+/);
  if (tokens[0] !== "kubectl") return null;

  if (/--dry-run(?:=|\s+)(?:server|client)\b/.test(cmd)) return cmd;
  if (/--dry-run\b/.test(cmd)) return null;

  const args: string[] = [];
  for (let i = 1; i < tokens.length && args.length < 2; i++) {
    const token = tokens[i];
    if (token.startsWith("-")) {
      if (!token.includes("=") && FLAGS_WITH_VALUE.has(token)) i++;
      continue;
    }
    args.push(token);
  }

  const [verb, sub] = args;
  const mutating =
    verb === "rollout"
      ? MUTATING_ROLLOUT.has(sub ?? "")
      : MUTATING_VERBS.has(verb ?? "");

  return mutating ? `${cmd} --dry-run=server` : null;
}
