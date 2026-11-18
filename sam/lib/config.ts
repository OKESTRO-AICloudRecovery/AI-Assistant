function getEnv(name: string): string | undefined {
  const value = process.env[name];

  if (!value || value.trim() === "") {
    return undefined;
  }

  return value;
}

export function requireEnv(name: string): string {
  const value = getEnv(name);

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function optional(name: string, defaultValue: string): string {
  return getEnv(name) ?? defaultValue;
}

function optionalNumber(name: string, defaultValue: number): number {
  const raw = getEnv(name);

  if (!raw) {
    return defaultValue;
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid number environment variable: ${name}`);
  }

  return parsed;
}

function optionalBoolean(name: string, defaultValue: boolean): boolean {
  const raw = getEnv(name);

  if (!raw) {
    return defaultValue;
  }

  return raw === "true" || raw === "1" || raw.toUpperCase() === "TRUE";
}

function csv(name: string, defaultValue: string[]): string[] {
  const raw = getEnv(name);

  if (!raw) {
    return defaultValue;
  }

  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * SAM (Solution & Action Module) 설정.
 *
 * 승인된 해결책을 대상 클러스터의 apiserver 를 통해서만 실행한다 (design/EXECUTION-PATH — SSH 경로는 없앴다).
 *  - k8s 타입 → 알람 클러스터의 조치용 토큰으로 SAM 안에서 kubectl (아래 k8sExec 블록)
 *  - node 타입 → 같은 토큰으로 apiserver pods/proxy 를 거쳐 그 노드의 node-action-agent (아래 nodeExec 블록)
 */
export const config = {
  port: optionalNumber("PORT", 9100),
  dryRun: optionalBoolean("DRY_RUN", true),

  auth: {
    // n8n / WMS 가 SAM을 호출할 때 사용하는 토큰
    get bearerToken() {
      return requireEnv("SAM_BEARER_TOKEN");
    },
    // n8n, WMS IP 등을 허용한다. (실질 출발지 제한은 호스트 방화벽 권장)
    allowedIps: csv("SAM_ALLOWED_IPS", ["127.0.0.1"]),
  },

  /**
   * k8s 타입 실행 — 알람의 cluster 라벨로 WMS 클러스터 접속정보를 찾아, 조치용 토큰(sam-actor)으로
   * SAM 안에서 kubectl 을 실행한다(apiserver 직접 호출). 조치용 토큰을 못 찾으면 실행하지 않고 단계마다 이유를 남긴다.
   */
  k8sExec: {
    /** 명령 하나의 실행 시간 상한. 기본 120초 (실험 F1-2: sleep 60 이 60초 예산을 다 써 거짓 실패) */
    commandTimeoutMs: optionalNumber("K8S_COMMAND_TIMEOUT_MS", 120000),

    /** stdout · stderr 각각의 저장 상한(바이트). 넘으면 잘라내고 잘라냈다고 표시한다. */
    maxOutputBytes: optionalNumber("K8S_MAX_OUTPUT_BYTES", 256 * 1024),

    /**
     * DRY_RUN 중 변경 명령(kubectl patch · scale · delete · rollout restart 등)을 건너뛰는 대신
     * --dry-run=server 를 붙여 실행해 apiserver 검증(권한 · 정책 · 대상 존재)까지 받는다. apiserver 경로 전용.
     */
    serverDryRun: optionalBoolean("K8S_SERVER_DRY_RUN", false),

    /** WMS 접속정보 복호화 키. WMS 와 같은 값이어야 한다 (없으면 AUTH_SECRET). */
    get secretKey(): string {
      return getEnv("CLUSTER_SECRET_KEY") ?? getEnv("AUTH_SECRET") ?? "";
    },
  },

  /**
   * node 타입(예전 ssh) 실행 — 조치용 토큰으로 apiserver pods/proxy 를 거쳐 그 노드의 node-action-agent 가 실행.
   * 토큰이나 그 노드의 준비된 에이전트 파드를 못 찾으면 실행하지 않고 단계마다 이유를 남긴다.
   * 조치용 토큰 복호화 키는 위 k8sExec 와 같다.
   */
  nodeExec: {
    agentNamespace: optional("NODE_AGENT_NAMESPACE", "node-action"),
    agentPort: optionalNumber("NODE_AGENT_PORT", 9102),
    /** 명령 하나의 실행 시간 상한 (에이전트에 timeoutSec 로 넘긴다). 기본 120초 */
    commandTimeoutMs: optionalNumber("NODE_COMMAND_TIMEOUT_MS", 120000),
  },

  /**
   * 승인 토큰 확인 (design/EXECUTION-PATH 5단계).
   * WMS 가 승인 · 롤백 때 서명한 토큰(요청의 approval)에 실행하려는 모든 단계가 들어 있는지 본다.
   *  - "off"(기본): 확인하지 않는다 (토큰이 오면 노드 에이전트에는 그대로 넘긴다)
   *  - "log": 확인하고 결과만 로그로 남긴다 — 실패해도 실행
   *  - "enforce": 확인에 실패하면 실행하지 않고 403
   * 알 수 없는 값은 log 로 본다 (실행은 막지 않되 확인 결과는 남긴다).
   */
  approval: {
    mode: ((): "off" | "log" | "enforce" => {
      const raw = optional("APPROVAL_MODE", "off").trim().toLowerCase();
      return raw === "off" || raw === "enforce" ? raw : "log";
    })(),
    /** WMS 서명 공개키 — Ed25519 공개키 PEM(SPKI) 을 base64 한 줄로 (PEM 그대로도 받음) */
    get publicKey(): string {
      return getEnv("WMS_APPROVAL_PUBLIC_KEY") ?? "";
    },
  },

  command: {
    maxCommandLength: optionalNumber("SAM_MAX_COMMAND_LENGTH", 2000),

    /**
     * 위험 명령어 패턴 차단 여부. (node / k8s 공통)
     *
     * 기본 false: 해결책은 사람이 검토 후 승인하므로 승인된 command를 전부 실행한다.
     * SAM_COMMAND_FILTER=true 로 설정하면 아래 dangerousPatterns 차단이 켜진다.
     */
    filterEnabled: optionalBoolean("SAM_COMMAND_FILTER", false),

    /**
     * 명령어 정책.
     * 호스트/클러스터를 통째로 파괴하는 명령(rm -rf /, mkfs, reboot, delete node/namespace, drain 등)과
     * 셸 합성/주입(;, `, $(), | sh ...)을 차단한다. 개별 리소스 조작(kubectl apply/scale 등)은 허용.
     */
    dangerousPatterns: [
      /\brm\s+-rf\s+\/(?:\s|$)/,
      /\brm\s+-rf\s+\/\*/,
      /\brm\s+-rf\s+\/etc\b/,
      /\brm\s+-rf\s+\/usr\b/,
      /\brm\s+-rf\s+\/var\b/,
      /\brm\s+-rf\s+\/home\b/,
      /\brm\s+-rf\s+\/boot\b/,
      /\brm\s+-rf\s+\/lib\b/,
      /\brm\s+-rf\s+\/bin\b/,
      /\brm\s+-rf\s+\/sbin\b/,

      /\bmkfs\./,
      /\bdd\s+if=/,
      />\s*\/dev\/sd[a-z]/,
      />\s*\/dev\/nvme/,
      />\s*\/dev\/disk/,

      /\bshutdown\b/,
      /\breboot\b/,
      /\bpoweroff\b/,
      /\bhalt\b/,
      /\binit\s+[06]\b/,

      // 클러스터를 통째로 무너뜨리는 kubectl 명령은 차단 (개별 리소스 조작은 허용)
      /\bkubectl\s+delete\s+(?:node|nodes|namespace|namespaces|ns)\b/,
      /\bkubectl\s+(?:drain|cordon|taint)\b/,

      // 셸 합성/주입 차단
      /;\s*\S/,
      /`/,
      /\$\(/,
      /\|\s*sh\b/,
      /\|\s*bash\b/,
      /&\s*$/,

      /\bsu\s+-/,
      /\bsudo\s+su\b/,
      /\bsudo\s+-i\b/,
      /\bsudo\s+bash\b/,
      /\bsudo\s+sh\b/,

      /\bcurl\b[^|;]*\|\s*(?:sh|bash)\b/,
      /\bwget\b[^|;]*\|\s*(?:sh|bash)\b/,

      /:\(\)\s*{\s*:\|:&\s*};:/,
    ],
  },

  db: {
    get url() {
      return requireEnv("DATABASE_URL");
    },
  },

  // 롤백을 허용하는 alerts.status 값
  rollbackAllowedStatuses: csv("SAM_ROLLBACK_ALLOWED_STATUSES", [
    "done",
    "resolved",
  ]),

  logLevel: optional("LOG_LEVEL", "info"),
};
