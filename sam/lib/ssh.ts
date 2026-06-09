import crypto from "crypto";
import fs from "fs";
import { Client, type ConnectConfig } from "ssh2";
import { config } from "./config";
import { logger } from "./logger";

export type SshCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

/** "SHA256:" 접두/base64 패딩/콜론/공백/대소문자 차이를 흡수해 비교용으로 정규화 */
function normalizeFingerprint(value: string): string {
  return value
    .trim()
    .replace(/^SHA256:/i, "")
    .replace(/=+$/, "")
    .replace(/:/g, "")
    .toLowerCase();
}

/**
 * 마스터가 제시한 호스트키(raw Buffer)의 SHA256 지문이 설정된 K3S_HOST_KEY와 일치하는지 검증.
 * OpenSSH 스타일 base64 지문과 hex 지문 모두 허용한다.
 */
function verifyHostKey(key: Buffer): boolean {
  const expected = normalizeFingerprint(config.k3s.hostKey);
  const actualBase64 = normalizeFingerprint(
    crypto.createHash("sha256").update(key).digest("base64"),
  );
  const actualHex = normalizeFingerprint(
    crypto.createHash("sha256").update(key).digest("hex"),
  );

  const ok = expected === actualBase64 || expected === actualHex;

  if (!ok) {
    logger.error(
      { masterHost: config.k3s.masterHost },
      "k3s master SSH host key mismatch — refusing connection (possible MITM)",
    );
  }

  return ok;
}

/**
 * k3s 마스터 노드 SSH 인증 설정을 만든다.
 *
 * - K3S_SSH_PASSWORD 가 설정되어 있으면 비밀번호 인증을 사용한다.
 *   (서버가 keyboard-interactive 만 허용하는 경우도 대비해 tryKeyboard 활성화)
 * - 비어 있으면 K3S_SSH_KEY_PATH 의 개인키로 키 인증을 사용한다.
 */
function buildAuthConfig(): Pick<
  ConnectConfig,
  "password" | "privateKey" | "tryKeyboard"
> {
  const password = config.k3s.sshPassword;

  if (password) {
    return { password, tryKeyboard: true };
  }

  return { privateKey: fs.readFileSync(config.k3s.sshKeyPath, "utf8") };
}

/**
 * k3s 마스터 노드에 SSH 접속하여 명령(주로 kubectl)을 실행한다.
 */
export async function runSshCommand(params: {
  host: string;
  command: string;
  timeoutMs?: number;
}): Promise<SshCommandResult> {
  const auth = buildAuthConfig();
  const password = config.k3s.sshPassword;

  // 호스트키 핀이 설정돼 있으면 검증, 없으면 경고만 남기고 진행(설정 강력 권장).
  const hostKeyConfigured = config.k3s.hostKey.trim().length > 0;
  if (!hostKeyConfigured) {
    logger.warn(
      { masterHost: config.k3s.masterHost },
      "K3S_HOST_KEY not set — k3s master SSH host key is NOT verified (MITM risk)",
    );
  }

  return new Promise((resolve) => {
    const conn = new Client();

    let stdout = "";
    let stderr = "";
    let completed = false;

    const timeout = setTimeout(() => {
      if (completed) return;

      completed = true;
      conn.end();

      resolve({
        stdout,
        stderr: `SSH command timeout after ${params.timeoutMs ?? config.k3s.commandTimeoutMs}ms`,
        exitCode: 1,
      });
    }, params.timeoutMs ?? config.k3s.commandTimeoutMs);

    conn
      .on("ready", () => {
        conn.exec(params.command, (err, stream) => {
          if (err) {
            clearTimeout(timeout);
            completed = true;
            conn.end();

            resolve({
              stdout,
              stderr: err.message,
              exitCode: 1,
            });

            return;
          }

          stream
            .on("close", (code: number | null) => {
              if (completed) return;

              clearTimeout(timeout);
              completed = true;
              conn.end();

              resolve({
                stdout,
                stderr,
                exitCode: code ?? 0,
              });
            })
            .on("data", (data: Buffer) => {
              stdout += data.toString();
            });

          stream.stderr.on("data", (data: Buffer) => {
            stderr += data.toString();
          });
        });
      })
      // 서버가 비밀번호를 keyboard-interactive 방식으로 요구하는 경우 응답
      .on(
        "keyboard-interactive",
        (_name, _instructions, _lang, prompts, finish) => {
          finish(prompts.map(() => password));
        },
      )
      .on("error", (err) => {
        if (completed) return;

        clearTimeout(timeout);
        completed = true;

        resolve({
          stdout,
          stderr: err.message,
          exitCode: 1,
        });
      })
      .connect({
        host: params.host,
        port: config.k3s.sshPort,
        username: config.k3s.sshUser,
        readyTimeout: config.k3s.connectTimeoutMs,
        ...auth,
        ...(hostKeyConfigured
          ? { hostVerifier: (key: Buffer) => verifyHostKey(key) }
          : {}),
      });
  });
}
