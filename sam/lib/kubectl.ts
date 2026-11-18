import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "./config";
import { renderKubeconfig, type ActionConn } from "./k8s-access";

export type LocalCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

/**
 * SAM 이 root 로 돌 때는 명령을 nobody 로 낮춰 실행한다.
 * 해결책 명령(kubectl 과 grep · sleep 같은 보조 명령)이 SAM 프로세스 환경변수(/proc/1/environ —
 * DB 접속정보 · 복호화 키)나 root 만 읽을 수 있는 파일을 읽지 못하게 하기 위함이다.
 */
const NOBODY = 65534;

/** stdout · stderr 를 상한까지만 모으고, 넘친 양을 기록한다. */
class OutputBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private dropped = 0;

  constructor(private readonly limit: number) {}

  push(data: Buffer): void {
    const room = this.limit - this.size;
    if (room <= 0) {
      this.dropped += data.length;
      return;
    }
    const part = data.length <= room ? data : data.subarray(0, room);
    this.chunks.push(part);
    this.size += part.length;
    this.dropped += data.length - part.length;
  }

  text(): string {
    const body = Buffer.concat(this.chunks).toString("utf8");
    return this.dropped > 0
      ? `${body}\n…(출력이 길어 ${this.dropped}바이트를 잘라냄)`
      : body;
  }
}

/**
 * 조치용 토큰으로 만든 임시 kubeconfig 를 두고 셸 명령 하나를 SAM 안에서 실행한다.
 *  - 호출마다 임시 디렉터리를 만들고(kubeconfig 0600) 끝나면 통째로 지운다
 *  - 환경변수는 PATH · HOME(임시 디렉터리) · KUBECONFIG · NODE_ENV 만 넘긴다 (SAM 의 비밀값을 물려주지 않음)
 *  - 시간 상한을 넘으면 프로세스 그룹째 종료하고 exitCode 124 로 돌려준다
 */
export async function runKubectlCommand(
  conn: ActionConn,
  command: string,
  options: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    /** stdin 으로 넘길 내용 (예: kubectl create --raw … -f - 의 요청 본문). 명령줄에 남기지 않으려고 쓴다 */
    input?: string;
  } = {},
): Promise<LocalCommandResult> {
  const timeoutMs = options.timeoutMs ?? config.k8sExec.commandTimeoutMs;
  const limit = options.maxOutputBytes ?? config.k8sExec.maxOutputBytes;
  const dropPrivileges =
    typeof process.getuid === "function" && process.getuid() === 0;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sam-kube-"));
  const kubeconfig = path.join(dir, "config");

  try {
    await fs.writeFile(kubeconfig, renderKubeconfig(conn), { mode: 0o600 });
    if (dropPrivileges) {
      await fs.chown(dir, NOBODY, NOBODY);
      await fs.chown(kubeconfig, NOBODY, NOBODY);
    }

    return await new Promise<LocalCommandResult>((resolve) => {
      const stdout = new OutputBuffer(limit);
      const stderr = new OutputBuffer(limit);
      let settled = false;
      let timedOut = false;

      const finish = (result: LocalCommandResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      let child: ChildProcess;
      try {
        child = spawn("/bin/sh", ["-c", command], {
          cwd: dir,
          // NODE_ENV 는 비밀값이 아니고 Next 의 타입 확장(ProcessEnv)이 필수로 요구해서 함께 넘긴다.
          env: {
            NODE_ENV: process.env.NODE_ENV,
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: dir,
            KUBECONFIG: kubeconfig,
          },
          stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
          // 프로세스 그룹 리더로 띄워 타임아웃 때 자식(파이프 뒤 명령 포함)까지 함께 종료한다.
          detached: true,
          ...(dropPrivileges ? { uid: NOBODY, gid: NOBODY } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        resolve({ stdout: "", stderr: `spawn failed: ${message}`, exitCode: 127 });
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, timeoutMs);

      child.stdout?.on("data", (data: Buffer) => stdout.push(data));
      child.stderr?.on("data", (data: Buffer) => stderr.push(data));
      if (options.input !== undefined) {
        // 자식이 stdin 을 다 읽기 전에 끝나도(EPIPE) SAM 이 죽지 않게 오류를 삼킨다 — 결과는 종료 코드로 판단
        child.stdin?.on("error", () => {});
        child.stdin?.end(options.input);
      }

      child.on("error", (error) => {
        const err = stderr.text();
        finish({
          stdout: stdout.text(),
          stderr: `${err}${err ? "\n" : ""}spawn error: ${error.message}`,
          exitCode: 127,
        });
      });

      child.on("close", (code) => {
        if (timedOut) {
          const err = stderr.text();
          finish({
            stdout: stdout.text(),
            stderr: `${err}${err ? "\n" : ""}command timeout after ${timeoutMs}ms`,
            exitCode: 124,
          });
          return;
        }
        finish({
          stdout: stdout.text(),
          stderr: stderr.text(),
          exitCode: code ?? 1,
        });
      });
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
