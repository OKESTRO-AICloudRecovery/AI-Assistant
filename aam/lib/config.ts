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
  port: optionalNumber("PORT", 9000),
  dryRun: optionalBoolean("DRY_RUN", true),

  auth: {
    get bearerToken() {
      return requireEnv("AAM_BEARER_TOKEN");
    },
    allowedIps: csv("AAM_ALLOWED_IPS", ["127.0.0.1"]),
  },

  ssh: {
    user: optional("SSH_USER", "hm"),
    port: optionalNumber("SSH_PORT", 22),
    keyPath: optional("SSH_KEY_PATH", "/run/secrets/aam_key"),
    connectTimeoutMs: optionalNumber("SSH_TIMEOUT_MS", 15000),
    commandTimeoutMs: optionalNumber("SSH_COMMAND_TIMEOUT_MS", 60000),
  },

  command: {
    maxCommandLength: optionalNumber("AAM_MAX_COMMAND_LENGTH", 2000),

    /**
     * 위험 명령어 패턴 차단 여부.
     *
     * 기본 false: 해결책은 사람이 검토 후 승인하므로, 승인된 command는 전부 실행한다.
     * (실제 적용을 위해선 차단이 없어야 한다. 안전 테스트는 DRY_RUN=true로 수행.)
     * AAM_COMMAND_FILTER=true 로 설정하면 아래 dangerousPatterns 차단이 다시 켜진다.
     */
    filterEnabled: optionalBoolean("AAM_COMMAND_FILTER", false),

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

      /\bsystemctl\s+(?:stop|disable|mask|kill|isolate|poweroff|reboot|halt)\b/,
      /\bsudo\s+systemctl\s+(?:stop|disable|mask|kill|isolate|poweroff|reboot|halt)\b/,

      /\bkubectl\s+(?:delete\s+node|delete\s+namespace|delete\s+ns|drain|cordon|uncordon|scale|patch|edit|replace|apply|create|taint)\b/,
      /\bkubectl\s+label\b.*--overwrite/,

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

  logLevel: optional("LOG_LEVEL", "info"),
};
