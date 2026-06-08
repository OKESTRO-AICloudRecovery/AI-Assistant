import crypto from "crypto";
import fs from "fs";
import { Client } from "ssh2";
import { config } from "./config";
import { logger } from "./logger";

/** "SHA256:" 접두/base64 패딩/콜론/공백/대소문자 차이를 흡수해 비교용으로 정규화 */
function normalizeFingerprint(value: string): string {
  return value
    .trim()
    .replace(/^SHA256:/i, "")
    .replace(/=+$/, "")
    .replace(/:/g, "")
    .toLowerCase();
}

/** SSH_KNOWN_HOSTS("host=SHA256:...,host2=...")에서 해당 host의 핀 지문을 찾는다. */
function expectedFingerprintFor(host: string): string | undefined {
  for (const entry of config.ssh.knownHosts) {
    const idx = entry.indexOf("=");
    if (idx === -1) continue;
    if (entry.slice(0, idx).trim() === host) return entry.slice(idx + 1).trim();
  }
  return undefined;
}

/**
 * 대상 호스트의 SSH 호스트키 검증기.
 * - 핀이 설정돼 있으면 SHA256 지문(base64/hex) 일치 여부로 검증한다.
 * - 핀이 없으면: SSH_STRICT_HOST_KEY=true면 거부, 아니면 경고 후 수락(기존 동작 유지).
 */
function makeHostVerifier(host: string) {
  return (key: Buffer): boolean => {
    const expected = expectedFingerprintFor(host);

    if (!expected) {
      if (config.ssh.strictHostKey) {
        logger.error(
          { host },
          "no pinned host key and SSH_STRICT_HOST_KEY=true — refusing connection",
        );
        return false;
      }
      logger.warn(
        { host },
        "SSH host key not pinned — NOT verified (MITM risk). Set SSH_KNOWN_HOSTS to pin.",
      );
      return true;
    }

    const exp = normalizeFingerprint(expected);
    const base64 = normalizeFingerprint(
      crypto.createHash("sha256").update(key).digest("base64"),
    );
    const hex = normalizeFingerprint(
      crypto.createHash("sha256").update(key).digest("hex"),
    );

    const ok = exp === base64 || exp === hex;
    if (!ok) {
      logger.error(
        { host },
        "SSH host key mismatch — refusing connection (possible MITM)",
      );
    }
    return ok;
  };
}

export type SshCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export async function runSshCommand(params: {
  host: string;
  command: string;
  timeoutMs?: number;
}): Promise<SshCommandResult> {
  const privateKey = fs.readFileSync(config.ssh.keyPath, "utf8");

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
        stderr: `SSH command timeout after ${params.timeoutMs ?? config.ssh.commandTimeoutMs}ms`,
        exitCode: 1,
      });
    }, params.timeoutMs ?? config.ssh.commandTimeoutMs);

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
        port: config.ssh.port,
        username: config.ssh.user,
        privateKey,
        readyTimeout: config.ssh.connectTimeoutMs,
        hostVerifier: makeHostVerifier(params.host),
      });
  });
}
