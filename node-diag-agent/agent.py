#!/usr/bin/env python3
"""
Node Diagnostics Agent (read-only)
==================================
고객사 클러스터의 각 노드에 DaemonSet 으로 배포되어, 호스트 파일시스템 상태를
"읽기 전용"으로 조회하는 작은 HTTP 서비스.

왜 필요한가 (기존 MCP 로는 안 되는 것):
  Prometheus/Loki/K8s API 는 알람의 '증상'은 주지만, 노드에서만 얻을 수 있는 '원인'은 못 준다.
  현재 alert rule 기준으로 각 op 가 메우는 공백:
    - DiskAlmostFull   : 어느 디렉터리/파일이 용량을 먹는가(du), inode 고갈(df -i),
                         삭제됐지만 열려있어 공간이 안 도는 파일(deleted-but-open)
    - NodeHighCpu/Mem  : 어느 '프로세스'가 자원을 소모하는가 (per-process 메트릭은 없음)
    - PodOOMKilled     : 커널 oom-killer 상세(왜 그 victim, cgroup vs node OOM)
    - NodeNotReady/Down: dmesg, load·D-state(uninterruptible)·PID 고갈
    - PodCrashLooping  : 커널 레벨 segfault/OOM
    - PodImagePullError: 노드의 DNS/hosts/컨테이너 런타임 레지스트리 설정

안전 설계 (SSH 대비 이 방식을 택한 이유):
  - 호스트를 read-only hostPath 로만 마운트한다 (`/` → HOST_ROOT, `/proc` → HOST_PROC).
    설령 컨테이너가 root 로 돌아도 호스트에 '쓰기'는 불가능하다.
  - 셸을 열지 않는다. 고정된 op allowlist 만 받고, 인자는 화이트리스트 검증(경로 prefix,
    depth 상한) 후 argv 배열로 subprocess 실행한다 (shell=False). 임의 명령 실행이 아니다.
  - 외부에 포트를 열지 않는다. 우리쪽 MCP 는 이 agent 에 직접 붙지 않고, Kubernetes API server
    의 pods/proxy 를 경유해 호출한다. 즉 접근 통제는 이미 있는 read-only RBAC 가 담당한다.
  - 요청마다 timeout, 출력 크기 상한(truncate) 을 건다.

root 로 실행하는 이유:
  du 로 /var/lib/docker 같은 root 소유 디렉터리를 순회하고, /proc/<pid>/fd 로 다른 프로세스가
  붙잡은 삭제 파일을 보려면 read 권한이 필요하다. 마운트가 전부 read-only 이므로 root 여도
  호스트를 변경할 수 없다 (읽기 전용의 힘 + 쓰기 불가의 안전을 동시에).

엔드포인트 (모두 GET, JSON 반환):
  /healthz                 상태 확인
  /df                      파일시스템별 사용률 + inode (df / df -i 상당)
  /du?path=&depth=         디렉터리 용량 분해 (du --max-depth)
  /topfiles?path=&top=     가장 큰 파일 목록
  /deleted                 삭제됐지만 열려있는(공간 미반환) 파일
  /proctop?by=cpu|mem&top= CPU/메모리 상위 프로세스 (per-process)
  /kmsg?filter=&lines=      커널 링버퍼(dmesg): oom-killer/segfault/I-O 오류 등
  /nodestat                load·uptime·메모리 요약 + 프로세스 상태(D/Z)·PID 고갈
  /netcfg                   노드 DNS(resolv.conf)/hosts/컨테이너 런타임 레지스트리 설정

환경변수:
  HOST_ROOT   호스트 루트가 마운트된 경로 (기본 /host/root)
  HOST_PROC   호스트 /proc 가 마운트된 경로 (기본 /host/proc)
  NODE_NAME   노드 이름 (Downward API 로 주입, healthz 표기용)
  AGENT_PORT  수신 포트 (기본 9101)
  CMD_TIMEOUT 명령 timeout 초 (기본 25)

권한 참고: /kmsg(dmesg)는 kernel.dmesg_restrict=1 환경에서 CAP_SYSLOG 가 필요하다.
  DaemonSet 매니페스트에서 capabilities.add: ["SYSLOG"] 로만 부여한다(그 외 전부 drop).
"""

import os
import re
import json
import time
import base64
import shutil
import logging
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("node-diag-agent")

HOST_ROOT = os.environ.get("HOST_ROOT", "/host/root").rstrip("/") or "/"
HOST_PROC = os.environ.get("HOST_PROC", "/host/proc").rstrip("/")
NODE_NAME = os.environ.get("NODE_NAME", "")
AGENT_PORT = int(os.environ.get("AGENT_PORT", "9101"))
CMD_TIMEOUT = int(os.environ.get("CMD_TIMEOUT", "25"))

# 출력 상한 (LLM 컨텍스트 보호 + 폭주 방지)
MAX_ENTRIES = 200          # du/topfiles/deleted 최대 항목 수
MAX_DU_DEPTH = 4           # du --max-depth 상한
MAX_TOP_FILES = 100        # topfiles 최대 top N
MAX_PROC = 50              # proctop 최대 프로세스 수
MAX_KMSG_LINES = 400       # kmsg 최대 반환 줄 수
CPU_SAMPLE_SEC = 0.5       # proctop(by=cpu) 두 샘플 사이 간격
_CLK_TCK = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100

# kmsg 기본 필터: 장애 원인으로 직결되는 커널 이벤트만
_KMSG_DEFAULT = r"(?i)(oom|out of memory|kill|segfault|general protection|" \
                r"blocked for more than|hung task|call trace|I/O error|" \
                r"EXT4-fs error|XFS|filesystem|reset|link is down|panic)"

# df 에서 제외할 가상 파일시스템 (실제 디스크를 쓰지 않음)
_PSEUDO_FS = {
    "proc", "sysfs", "cgroup", "cgroup2", "devpts", "mqueue", "debugfs",
    "tracefs", "securityfs", "pstore", "bpf", "configfs", "devtmpfs",
    "autofs", "hugetlbfs", "fusectl", "ramfs", "binfmt_misc", "nsfs",
    "rpc_pipefs", "selinuxfs", "fuse.gvfsd-fuse",
}


class DiagError(Exception):
    """요청자에게 그대로 노출해도 되는 사용자 오류(잘못된 경로/파라미터 등)."""


# ──────────────────────────────────────────────
# 경로 검증: 호스트 경로 → 컨테이너 내 마운트 경로
# ──────────────────────────────────────────────

def _resolve_host_path(host_path: str) -> str:
    """
    사용자가 준 '호스트 절대경로'(/var/log 등)를 HOST_ROOT 아래 실제 경로로 변환하고,
    심볼릭 링크를 따라가도 HOST_ROOT 밖으로 벗어나지 못하게 검증한다.
    """
    p = (host_path or "/").strip()
    if not p.startswith("/"):
        raise DiagError(f"path 는 절대경로여야 합니다: {p!r}")
    # 상위 탈출·중복 슬래시 정리
    joined = os.path.normpath(os.path.join(HOST_ROOT, p.lstrip("/")))
    real = os.path.realpath(joined)
    root_real = os.path.realpath(HOST_ROOT)
    if real != root_real and not real.startswith(root_real + os.sep):
        raise DiagError(f"허용 범위(호스트 루트) 밖의 경로입니다: {p!r}")
    if not os.path.exists(real):
        raise DiagError(f"경로가 존재하지 않습니다: {p!r}")
    return real


def _to_host_view(container_path: str) -> str:
    """컨테이너 내 경로(HOST_ROOT/...)를 다시 호스트 관점 경로(/...)로 되돌린다(응답 표기용)."""
    root_real = os.path.realpath(HOST_ROOT)
    if container_path == root_real:
        return "/"
    if container_path.startswith(root_real + os.sep):
        return container_path[len(root_real):]
    return container_path


def _run(argv: list, timeout: int = None) -> tuple:
    """allowlist 로 만들어진 argv 를 shell 없이 실행. (exit_code, stdout, stderr, truncated)."""
    timeout = timeout or CMD_TIMEOUT
    logger.info("run: %s", " ".join(argv))
    try:
        proc = subprocess.run(
            argv, capture_output=True, text=True, timeout=timeout, shell=False,
        )
    except subprocess.TimeoutExpired:
        raise DiagError(f"명령이 {timeout}s 안에 끝나지 않았습니다.")
    except FileNotFoundError:
        raise DiagError(f"필요한 명령을 찾을 수 없습니다: {argv[0]}")
    return proc.returncode, proc.stdout, proc.stderr


# ──────────────────────────────────────────────
# op 구현
# ──────────────────────────────────────────────

def op_df() -> dict:
    """
    /host/proc/mounts 를 파싱해 실제 파일시스템을 열거하고, 각 마운트에 statvfs 를 걸어
    용량/사용률/inode 를 계산한다. (df + df -i 를 순수 read-only 로 재현 → nsenter 불필요)
    """
    mounts_file = os.path.join(HOST_PROC, "mounts")
    filesystems = []
    seen = set()
    try:
        with open(mounts_file, "r") as f:
            lines = f.readlines()
    except OSError as e:
        raise DiagError(f"{mounts_file} 를 읽을 수 없습니다: {e}")

    for line in lines:
        parts = line.split()
        if len(parts) < 3:
            continue
        device, mountpoint, fstype = parts[0], parts[1], parts[2]
        if fstype in _PSEUDO_FS:
            continue
        # mount 는 8진 이스케이프(\040=공백)를 쓴다 → 복원
        mountpoint = mountpoint.encode().decode("unicode_escape")
        if mountpoint in seen:
            continue
        seen.add(mountpoint)

        target = HOST_ROOT if mountpoint == "/" else os.path.join(HOST_ROOT, mountpoint.lstrip("/"))
        try:
            st = os.statvfs(target)
        except OSError:
            # 마운트가 컨테이너에 전파되지 않았거나 접근 불가 → 건너뜀
            continue

        total = st.f_blocks * st.f_frsize
        free = st.f_bfree * st.f_frsize
        avail = st.f_bavail * st.f_frsize
        used = total - free
        use_pct = round(used / total * 100, 1) if total else 0.0

        inodes = st.f_files
        ifree = st.f_ffree
        iused = inodes - ifree
        iuse_pct = round(iused / inodes * 100, 1) if inodes else 0.0

        filesystems.append({
            "device": device,
            "mountpoint": mountpoint,
            "fstype": fstype,
            "size_bytes": total,
            "used_bytes": used,
            "avail_bytes": avail,
            "use_percent": use_pct,
            "inodes_total": inodes,
            "inodes_used": iused,
            "inodes_use_percent": iuse_pct,
        })

    # 사용률 높은 순 → diskAlmostFull 원인 마운트가 맨 위로
    filesystems.sort(key=lambda x: x["use_percent"], reverse=True)
    return {"op": "df", "node": NODE_NAME, "filesystems": filesystems}


def op_du(path: str, depth: int) -> dict:
    """du --max-depth 로 디렉터리 용량 분해. -x 로 한 파일시스템에 한정, -B1 로 실제 블록 사용량."""
    real = _resolve_host_path(path)
    if not os.path.isdir(real):
        raise DiagError(f"디렉터리가 아닙니다: {path!r}")
    depth = max(0, min(int(depth), MAX_DU_DEPTH))

    argv = ["du", "-x", "-B1", f"--max-depth={depth}", real]
    code, out, err = _run(argv)
    # du 는 접근 불가 항목이 있어도 부분 결과를 내므로 exit_code 만으로 실패 처리하지 않는다.

    entries = []
    for line in out.splitlines():
        try:
            size_str, p = line.split("\t", 1)
            entries.append({"size_bytes": int(size_str), "path": _to_host_view(p)})
        except ValueError:
            continue
    entries.sort(key=lambda x: x["size_bytes"], reverse=True)
    truncated = len(entries) > MAX_ENTRIES
    return {
        "op": "du",
        "node": NODE_NAME,
        "path": path,
        "max_depth": depth,
        "entries": entries[:MAX_ENTRIES],
        "truncated": truncated,
        "stderr_sample": err.strip()[:500] if err else "",
    }


def op_topfiles(path: str, top: int) -> dict:
    """du -a 로 파일 단위까지 집계 후 가장 큰 파일 top N (find 미의존)."""
    real = _resolve_host_path(path)
    if not os.path.isdir(real):
        raise DiagError(f"디렉터리가 아닙니다: {path!r}")
    top = max(1, min(int(top), MAX_TOP_FILES))

    # -a: 파일 포함, --max-depth 없이 전체 순회하되 결과는 파일만 추려 top N
    argv = ["du", "-x", "-a", "-B1", real]
    code, out, err = _run(argv)

    files = []
    for line in out.splitlines():
        try:
            size_str, p = line.split("\t", 1)
        except ValueError:
            continue
        if os.path.isfile(p):
            files.append({"size_bytes": int(size_str), "path": _to_host_view(p)})
    files.sort(key=lambda x: x["size_bytes"], reverse=True)
    return {
        "op": "topfiles",
        "node": NODE_NAME,
        "path": path,
        "top": top,
        "files": files[:top],
        "stderr_sample": err.strip()[:500] if err else "",
    }


_DELETED_RE = re.compile(r"\s\(deleted\)$")


def op_deleted() -> dict:
    """
    /host/proc/<pid>/fd/* 를 훑어 삭제됐지만 열려있는 파일을 찾는다.
    이런 파일은 `df` 상 공간을 계속 점유하지만 `du` 로는 안 보인다 (원인 미스터리의 단골).
    프로세스를 재시작하면 공간이 회수된다는 신호가 된다.
    """
    proc_root = HOST_PROC
    results = []
    total_bytes = 0
    try:
        pids = [d for d in os.listdir(proc_root) if d.isdigit()]
    except OSError as e:
        raise DiagError(f"{proc_root} 를 읽을 수 없습니다: {e}")

    for pid in pids:
        fd_dir = os.path.join(proc_root, pid, "fd")
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue  # 권한 없거나 이미 종료된 프로세스
        comm = ""
        try:
            with open(os.path.join(proc_root, pid, "comm")) as f:
                comm = f.read().strip()
        except OSError:
            pass
        for fd in fds:
            fd_path = os.path.join(fd_dir, fd)
            try:
                target = os.readlink(fd_path)
            except OSError:
                continue
            if not _DELETED_RE.search(target):
                continue
            try:
                size = os.stat(fd_path).st_size  # 삭제된 inode 를 따라가 현재 크기
            except OSError:
                size = 0
            total_bytes += size
            results.append({
                "pid": int(pid),
                "process": comm,
                "fd": fd,
                "size_bytes": size,
                "path": _DELETED_RE.sub("", target),
            })

    results.sort(key=lambda x: x["size_bytes"], reverse=True)
    truncated = len(results) > MAX_ENTRIES
    return {
        "op": "deleted",
        "node": NODE_NAME,
        "reclaimable_bytes_total": total_bytes,
        "count": len(results),
        "entries": results[:MAX_ENTRIES],
        "truncated": truncated,
    }


# ──────────────────────────────────────────────
# op: 프로세스 자원 사용 (NodeHighCpu / NodeHighMemory)
# ──────────────────────────────────────────────

def _read_proc_stat(pid: str) -> tuple:
    """/proc/<pid>/stat → (state, utime+stime ticks). comm 의 공백/괄호를 안전하게 처리."""
    with open(os.path.join(HOST_PROC, pid, "stat")) as f:
        data = f.read()
    rparen = data.rfind(")")
    fields = data[rparen + 2:].split()
    state = fields[0]
    utime = int(fields[11])  # field 14 (0-index: 11)
    stime = int(fields[12])  # field 15
    return state, utime + stime


def _proc_comm(pid: str) -> str:
    try:
        with open(os.path.join(HOST_PROC, pid, "comm")) as f:
            return f.read().strip()
    except OSError:
        return ""


def _proc_cmdline(pid: str) -> str:
    try:
        with open(os.path.join(HOST_PROC, pid, "cmdline"), "rb") as f:
            raw = f.read()
        cmd = raw.replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        return cmd[:160]
    except OSError:
        return ""


def _proc_rss_bytes(pid: str) -> int:
    """/proc/<pid>/status VmRSS (kB) → bytes. 커널 스레드 등 없으면 0."""
    try:
        with open(os.path.join(HOST_PROC, pid, "status")) as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        pass
    return 0


def _pids() -> list:
    try:
        return [d for d in os.listdir(HOST_PROC) if d.isdigit()]
    except OSError as e:
        raise DiagError(f"{HOST_PROC} 를 읽을 수 없습니다: {e}")


def op_proctop(by: str, top: int) -> dict:
    """CPU 또는 메모리 상위 프로세스. per-process 정보는 Prometheus 에 없다(cAdvisor 는 컨테이너 단위)."""
    by = (by or "cpu").lower()
    if by not in ("cpu", "mem"):
        raise DiagError("by 는 'cpu' 또는 'mem' 이어야 합니다.")
    top = max(1, min(int(top), MAX_PROC))
    entries = []

    if by == "mem":
        for pid in _pids():
            rss = _proc_rss_bytes(pid)
            if rss <= 0:
                continue
            entries.append({"pid": int(pid), "process": _proc_comm(pid),
                            "rss_bytes": rss, "cmdline": _proc_cmdline(pid)})
        entries.sort(key=lambda x: x["rss_bytes"], reverse=True)
    else:
        # CPU: 두 시점의 누적 tick 차이를 경과시간으로 나눠 %(코어 1개 기준) 산출
        t0 = {}
        for pid in _pids():
            try:
                _, ticks = _read_proc_stat(pid)
                t0[pid] = ticks
            except (OSError, ValueError, IndexError):
                continue
        time.sleep(CPU_SAMPLE_SEC)
        for pid, ticks0 in t0.items():
            try:
                _, ticks1 = _read_proc_stat(pid)
            except (OSError, ValueError, IndexError):
                continue
            delta = ticks1 - ticks0
            if delta <= 0:
                continue
            cpu_pct = round(100.0 * (delta / _CLK_TCK) / CPU_SAMPLE_SEC, 1)
            entries.append({"pid": int(pid), "process": _proc_comm(pid),
                            "cpu_percent": cpu_pct, "cmdline": _proc_cmdline(pid)})
        entries.sort(key=lambda x: x["cpu_percent"], reverse=True)

    return {"op": "proctop", "node": NODE_NAME, "by": by, "top": top,
            "processes": entries[:top]}


# ──────────────────────────────────────────────
# op: 커널 링버퍼 (PodOOMKilled / NodeNotReady / PodCrashLooping)
# ──────────────────────────────────────────────

def op_kmsg(filter_re: str, lines: int) -> dict:
    """dmesg 로 커널 이벤트 조회. oom-killer 상세/segfault/I-O·FS 오류는 노드에서만 보인다."""
    lines = max(1, min(int(lines), MAX_KMSG_LINES))
    pattern = filter_re if filter_re else _KMSG_DEFAULT
    if len(pattern) > 200:
        raise DiagError("filter 정규식이 너무 깁니다(최대 200자).")
    try:
        regex = re.compile(pattern)
    except re.error as e:
        raise DiagError(f"filter 정규식 오류: {e}")

    # dmesg 는 커널 링버퍼(네임스페이스 무관, 노드 전역)를 읽는다. dmesg_restrict=1 이면 CAP_SYSLOG 필요.
    code, out, err = _run(["dmesg", "--ctime"])
    if code != 0 and not out:
        raise DiagError(
            f"dmesg 실패: {err.strip()[:200]}. "
            "kernel.dmesg_restrict=1 환경이면 DaemonSet 에 capabilities.add: [\"SYSLOG\"] 가 필요합니다."
        )
    matched = [ln for ln in out.splitlines() if regex.search(ln)]
    truncated = len(matched) > lines
    return {
        "op": "kmsg",
        "node": NODE_NAME,
        "filter": pattern,
        "match_count": len(matched),
        "lines": matched[-lines:],   # 최신순으로 뒤쪽 N 줄
        "truncated": truncated,
    }


# ──────────────────────────────────────────────
# op: 노드 OS 상태 (NodeNotReady / NodeDown / 고부하 맥락)
# ──────────────────────────────────────────────

def _read_text(path: str, limit: int = 8192) -> str:
    try:
        with open(path) as f:
            return f.read(limit)
    except OSError:
        return ""


def op_nodestat() -> dict:
    """load·uptime·메모리 요약 + 프로세스 상태(D/Z)·PID 고갈. node-exporter 가 못 보는 것 위주."""
    result = {"op": "nodestat", "node": NODE_NAME}

    # load average + 실행/전체 프로세스 수
    la = _read_text(os.path.join(HOST_PROC, "loadavg")).split()
    if len(la) >= 4:
        run_total = la[3]  # "running/total"
        result["loadavg"] = {"1m": float(la[0]), "5m": float(la[1]), "15m": float(la[2]),
                             "runnable_per_total": run_total}

    up = _read_text(os.path.join(HOST_PROC, "uptime")).split()
    if up:
        result["uptime_seconds"] = int(float(up[0]))

    # 메모리 요약 (kB)
    meminfo = {}
    for line in _read_text(os.path.join(HOST_PROC, "meminfo")).splitlines():
        for key in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
            if line.startswith(key + ":"):
                meminfo[key] = int(line.split()[1]) * 1024  # bytes
    if meminfo:
        result["memory_bytes"] = meminfo

    # 프로세스 상태 집계 + D(uninterruptible)/Z(zombie) 목록 — I/O 멈춤·행 상태의 단서
    states = {}
    d_state, z_state = [], []
    for pid in _pids():
        try:
            state, _ = _read_proc_stat(pid)
        except (OSError, ValueError, IndexError):
            continue
        states[state] = states.get(state, 0) + 1
        if state == "D" and len(d_state) < 50:
            d_state.append({"pid": int(pid), "process": _proc_comm(pid)})
        elif state == "Z" and len(z_state) < 50:
            z_state.append({"pid": int(pid), "process": _proc_comm(pid)})
    result["process_state_counts"] = states
    result["uninterruptible_D"] = d_state
    result["zombie_Z"] = z_state

    # PID 고갈 여부
    pid_max = _read_text(os.path.join(HOST_PROC, "sys", "kernel", "pid_max")).strip()
    if pid_max.isdigit():
        used = sum(states.values())
        result["pids"] = {"used": used, "max": int(pid_max),
                          "use_percent": round(used / int(pid_max) * 100, 1)}
    return result


# ──────────────────────────────────────────────
# op: 노드 네트워크/런타임 설정 (PodImagePullError)
# ──────────────────────────────────────────────

def op_netcfg() -> dict:
    """노드의 DNS/hosts/컨테이너 런타임 레지스트리 설정을 읽는다(읽기 전용 파일). 이미지 pull 실패 원인 단서."""
    def host(p):
        return os.path.join(HOST_ROOT, p.lstrip("/"))

    files = {}
    for label, p in [
        ("resolv.conf", "/etc/resolv.conf"),
        ("hosts", "/etc/hosts"),
        ("containerd_config", "/etc/containerd/config.toml"),
        ("docker_daemon_json", "/etc/docker/daemon.json"),
        ("k3s_registries", "/etc/rancher/k3s/registries.yaml"),
    ]:
        content = _read_text(host(p), limit=16384)
        if content:
            files[label] = {"path": p, "content": content}
    return {
        "op": "netcfg",
        "node": NODE_NAME,
        "found": list(files.keys()),
        "files": files,
    }


# ──────────────────────────────────────────────
# HTTP 라우팅
# ──────────────────────────────────────────────

def _decode_seg(seg: str) -> dict:
    """base64url(JSON) 경로 세그먼트를 파라미터 dict 로 디코드한다.

    파라미터를 쿼리스트링(?path=/...)이 아니라 경로 세그먼트로 받는 이유:
      kube-apiserver 는 URL 에 인코딩된 슬래시(%2F)가 들어가면 400(BadRequest)으로 거절한다.
      경로(path) 인자는 항상 '/' 로 시작하므로 쿼리로 보내면 늘 걸린다. base64url 은 '/'·'?'·'&'
      를 포함하지 않아 pods/proxy 를 그대로 통과한다.
    """
    pad = seg + "=" * (-len(seg) % 4)
    try:
        return json.loads(base64.urlsafe_b64decode(pad).decode("utf-8"))
    except Exception as e:
        raise DiagError(f"파라미터 디코드 실패: {e}")


def _handle(op: str, params: dict) -> dict:
    def _p(key, default=None):
        v = params.get(key)
        return v if v is not None else default

    if op == "healthz":
        return {"status": "ok", "node": NODE_NAME, "host_root": HOST_ROOT}
    if op == "df":
        return op_df()
    if op == "du":
        return op_du(_p("path", "/"), _p("depth", 1))
    if op == "topfiles":
        return op_topfiles(_p("path", "/"), _p("top", 20))
    if op == "deleted":
        return op_deleted()
    if op == "proctop":
        return op_proctop(_p("by", "cpu"), _p("top", 15))
    if op == "kmsg":
        return op_kmsg(_p("filter", ""), _p("lines", 100))
    if op == "nodestat":
        return op_nodestat()
    if op == "netcfg":
        return op_netcfg()
    raise DiagError(f"알 수 없는 op: {op}")


class _Handler(BaseHTTPRequestHandler):
    def _write(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlsplit(self.path)
        try:
            # 경로: /<op> 또는 /<op>/<base64url(JSON params)>
            parts = parsed.path.strip("/").split("/", 1)
            op = parts[0] if parts and parts[0] else "healthz"
            if len(parts) > 1 and parts[1]:
                params = _decode_seg(parts[1])
            else:
                # 쿼리스트링 fallback (노드에서 직접 curl 로 디버깅할 때 편의)
                params = {k: v[0] for k, v in parse_qs(parsed.query).items()}
            result = _handle(op, params)
            self._write(result)
        except DiagError as e:
            self._write({"error": str(e)}, status=400)
        except Exception as e:  # 예기치 못한 오류
            logger.exception("unhandled error")
            self._write({"error": f"internal error: {e}"}, status=500)

    def log_message(self, fmt, *args):
        logger.info("HTTP %s - %s", self.address_string(), fmt % args)


def main():
    # du 가 없는 최소 이미지 방지용 사전 점검
    if shutil.which("du") is None:
        logger.warning("du 명령을 찾을 수 없습니다. coreutils 가 이미지에 포함돼야 합니다.")
    httpd = ThreadingHTTPServer(("0.0.0.0", AGENT_PORT), _Handler)
    logger.info("node-diag-agent listening on :%d (node=%s, host_root=%s)",
                AGENT_PORT, NODE_NAME or "?", HOST_ROOT)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        httpd.shutdown()


if __name__ == "__main__":
    main()
