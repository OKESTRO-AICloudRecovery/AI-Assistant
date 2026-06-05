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

export const config = {
  port: optionalNumber("PORT", 9100),
  dryRun: optionalBoolean("DRY_RUN", true),

  auth: {
    // n8n / WMS 가 SRM을 호출할 때 사용하는 토큰
    get bearerToken() {
      return requireEnv("SRM_BEARER_TOKEN");
    },
    // n8n, WMS VM IP 등을 허용한다.
    allowedIps: csv("SRM_ALLOWED_IPS", ["127.0.0.1"]),
  },

  // ssh 타입 → AAM 으로 위임할 때 사용하는 아웃바운드 설정
  aam: {
    baseUrl: optional("AAM_BASE_URL", "http://10.0.2.41:9000"),
    get bearerToken() {
      return requireEnv("AAM_BEARER_TOKEN");
    },
    requestTimeoutMs: optionalNumber("AAM_REQUEST_TIMEOUT_MS", 120000),
  },

  // k8s 타입 → k3s 마스터 노드로 위임(SSH + kubectl)할 때 사용하는 설정
  k3s: {
    masterHost: optional("K3S_MASTER_HOST", "10.0.2.40"),
    sshUser: optional("K3S_SSH_USER", "hm"),
    sshPort: optionalNumber("K3S_SSH_PORT", 22),

    /**
     * 인증 방식: K3S_SSH_PASSWORD 가 설정되면 비밀번호 인증(keyboard-interactive 포함),
     * 비어 있으면 K3S_SSH_KEY_PATH 의 개인키로 키 인증을 사용한다.
     */
    sshPassword: optional("K3S_SSH_PASSWORD", ""),
    sshKeyPath: optional("K3S_SSH_KEY_PATH", "/run/secrets/srm_key"),

    /**
     * 마스터 SSH 호스트키 핀(MITM 방지).
     * OpenSSH SHA256 지문(예: "SHA256:abc..." 또는 base64만) 또는 sha256 hex.
     * 설정되면 접속 시 서버 호스트키를 검증하고 불일치면 연결을 거부한다.
     * 비어 있으면 검증을 건너뛰되 경고를 남긴다. (운영에선 반드시 설정 권장)
     *
     * 지문 얻기:  ssh-keyscan -t ed25519 <MASTER> | ssh-keygen -lf -
     */
    hostKey: optional("K3S_HOST_KEY", ""),

    /**
     * kubectl 권한 회피용. 비어 있지 않으면 마스터에서 실행하는 각 명령 앞에 붙는다.
     * 예) "KUBECONFIG=/etc/rancher/k3s/k3s.yaml"
     */
    commandPrefix: optional("K3S_COMMAND_PREFIX", ""),

    connectTimeoutMs: optionalNumber("K3S_SSH_TIMEOUT_MS", 15000),
    commandTimeoutMs: optionalNumber("K3S_SSH_COMMAND_TIMEOUT_MS", 60000),
  },

  command: {
    maxCommandLength: optionalNumber("SRM_MAX_COMMAND_LENGTH", 2000),

    /**
     * 위험 명령어 패턴 차단 여부.
     *
     * 기본 false: 해결책은 사람이 검토 후 승인하므로 k3s 마스터로 가는 command를 전부 실행한다.
     * SRM_COMMAND_FILTER=true 로 설정하면 아래 dangerousPatterns 차단이 다시 켜진다.
     */
    filterEnabled: optionalBoolean("SRM_COMMAND_FILTER", false),

    /**
     * SRM(k3s 마스터) 명령어 정책.
     *
     * 전제: "쿠버네티스 문제는 쿠버네티스 명령어로만 해결한다."
     * 따라서 kubectl apply/scale/patch/rollout 등 정상적인 운영 명령은 허용하고,
     * 마스터 호스트 자체를 파괴하는 명령(rm -rf /, mkfs, reboot 등)과
     * 클러스터를 통째로 망가뜨리는 명령(delete node/namespace, drain)만 차단한다.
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
  rollbackAllowedStatuses: csv("SRM_ROLLBACK_ALLOWED_STATUSES", [
    "done",
    "resolved",
  ]),

  logLevel: optional("LOG_LEVEL", "info"),
};
