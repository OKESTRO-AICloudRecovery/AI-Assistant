import fs from "fs";
import { Client } from "ssh2";
import { config } from "./config";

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
      });
  });
}
