#!/usr/bin/env python3
"""
Node Action Agent
=================
SAM 이 승인된 노드 해결책(solution_type = node)을 실행하도록 각 노드에 DaemonSet 으로 배포되는
작은 HTTP 서비스. SAM 이 노드에 SSH 로 접속하던 경로를 대신한다 (design/EXECUTION-PATH 4단계).

호출 경로 — 노드 포트를 열지 않는다:
  SAM ─(kubectl, 조치용 토큰)→ 클러스터 apiserver pods/proxy → 이 파드
    POST /api/v1/namespaces/node-action/pods/<pod>:9102/proxy/v1/run

인증:
  요청 본문의 token(sam-actor ServiceAccount 토큰)을 apiserver 의 SelfSubjectReview 로 확인해,
  ALLOWED_USERNAMES 에 있는 주체일 때만 실행한다. apiserver 를 거치지 않고 파드 IP 로 직접 들어온
  요청도 이 확인을 통과해야 한다. 이 파드 자신의 ServiceAccount 에는 아무 권한도 필요 없다
  (SelfSubjectReview 는 보낸 토큰의 권한으로 호출된다). 승인 토큰(WMS 서명) 검증은 5단계에서 더한다.

실행:
  nsenter 로 호스트(PID 1)의 mount · uts · ipc · net · pid 네임스페이스에 들어가 명령을 실행한다.
  RUN_AS_USER 가 있으면 그 계정의 로그인 셸로(runuser -l), 없으면 root 의 sh 로 실행한다.
  예전 SSH 실행기와 같은 계정(예: sm)으로 두면 해결책 작성 규칙(sudo 는 필요할 때만)이 그대로 맞는다.
  시간 상한을 넘으면 프로세스 그룹째 종료하고 exitCode 124, 출력은 stdout · stderr 각각 상한까지만.

엔드포인트:
  GET  /healthz  → 200 {"ok": true, "node", "runAs"}
                   503 {"ok": false, "reason"} — RUN_AS_USER 계정이나 runuser 가 이 노드에 없음(60초마다 다시 확인).
                   readinessProbe 가 이걸 보므로 그 노드 파드는 Ready 에서 빠지고, SAM 은 그 노드의 해결책을 실행하지 않는다
  POST /v1/run   {"token", "command", "phase"?, "timeoutSec"?, "stepId"?, "approval"?}
                 (stepId · approval: 승인 토큰 확인용 — APPROVAL_MODE 가 log · enforce 일 때 본다)
                 → 200 {"status", "stdout", "stderr", "exitCode", "durationSeconds", "node"}
                   (명령이 실패해도 200 — 결과의 status/exitCode 로 구분. SAM 의 단계 결과와 같은 형식)
                 → 400 잘못된 요청 · 401 토큰 없음/무효 · 403 허용되지 않은 주체 또는 승인되지 않은 실행(enforce)
                   · 429 동시 실행 초과
                   · 503 토큰을 확인할 수 없음(apiserver 연결 실패) 또는 실행 계정 준비 안 됨(healthz 와 같은 이유)

환경변수:
  NODE_NAME            노드 이름 (Downward API, 결과 · 로그 표기용)
  AGENT_PORT           수신 포트 (기본 9102)
  ALLOWED_USERNAMES    실행을 허용할 주체, 쉼표 구분 (기본 system:serviceaccount:sam:sam-actor)
  RUN_AS_USER          호스트에서 명령을 실행할 계정 (비우면 root)
  DEFAULT_TIMEOUT      timeoutSec 를 안 보냈을 때 시간 상한 초 (기본 120)
  MAX_TIMEOUT          받을 수 있는 시간 상한 최대 초 (기본 600)
  MAX_OUTPUT_BYTES     stdout · stderr 각각 상한 (기본 262144)
  MAX_COMMAND_LENGTH   명령 길이 상한 (기본 4000)
  MAX_CONCURRENT       동시 실행 상한 (기본 2)
  APISERVER_URL        (선택) 토큰 확인에 쓸 apiserver. 기본은 in-cluster 주소
  APISERVER_CA         (선택) apiserver CA 파일. 기본은 ServiceAccount 의 ca.crt
  APPROVAL_MODE        승인 토큰 확인 off(기본) · log(결과만 기록) · enforce(실패면 403)
  WMS_APPROVAL_PUBLIC_KEY  WMS 서명 공개키 — Ed25519 공개키 PEM 을 base64 한 줄로 (cryptography 로 검증)

승인 토큰(5단계): WMS 가 승인 · 롤백 때 서명한 토큰에 실행할 단계의 [stepId, command] 가 그대로 있어야 한다.
SAM 을 거치지 않고 sam-actor 토큰만으로 임의 명령을 보내는 경우를 막는다. 만료 10분(시계 차이 60초 허용).
"""

import hashlib
import json
import os
import re
import signal
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"
NODE_NAME = os.environ.get("NODE_NAME", "")
AGENT_PORT = _int_env("AGENT_PORT", 9102)
ALLOWED_USERNAMES = {
    u.strip()
    for u in os.environ.get(
        "ALLOWED_USERNAMES", "system:serviceaccount:sam:sam-actor"
    ).split(",")
    if u.strip()
}
RUN_AS_USER = os.environ.get("RUN_AS_USER", "").strip()
MAX_TIMEOUT = max(1, _int_env("MAX_TIMEOUT", 600))
# 기본값이 최대값보다 크게 잘못 설정돼도 timeoutSec 없는 요청이 모두 거절되지 않게 최대값 이하로 맞춘다
DEFAULT_TIMEOUT = max(1, min(_int_env("DEFAULT_TIMEOUT", 120), MAX_TIMEOUT))
MAX_OUTPUT_BYTES = _int_env("MAX_OUTPUT_BYTES", 256 * 1024)
MAX_COMMAND_LENGTH = _int_env("MAX_COMMAND_LENGTH", 4000)
MAX_CONCURRENT = _int_env("MAX_CONCURRENT", 2)
# 승인 토큰에 해결책 단계 목록이 실리므로 넉넉히 둔다
MAX_BODY_BYTES = 512 * 1024
# 승인 토큰 확인 (5단계): off(기본) · log(결과만 기록) · enforce(실패면 거절). 알 수 없는 값은 log
_mode = os.environ.get("APPROVAL_MODE", "off").strip().lower()
APPROVAL_MODE = _mode if _mode in ("off", "log", "enforce") else "log"
APPROVAL_PUBLIC_KEY_RAW = os.environ.get("WMS_APPROVAL_PUBLIC_KEY", "").strip()
APPROVAL_CLOCK_SKEW = 60
PHASE_KEYS = {"precheck": "prechecks", "action": "actions", "rollback": "rollback"}
AUTH_CACHE_SECONDS = 60
HOST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
PHASES = {"precheck", "action", "rollback"}

_slots = threading.BoundedSemaphore(max(1, MAX_CONCURRENT))
_auth_cache = {}
_auth_lock = threading.Lock()


def log(event: str, **fields) -> None:
    record = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "event": event, "node": NODE_NAME}
    record.update(fields)
    print(json.dumps(record, ensure_ascii=False), flush=True)


class RequestError(Exception):
    """HTTP 상태와 함께 돌려줄 오류"""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ──────────────────────────────────────────────
# 인증 — SelfSubjectReview 로 토큰의 주체 확인
# ──────────────────────────────────────────────


def _apiserver_url() -> str:
    url = os.environ.get("APISERVER_URL", "").strip()
    if url:
        return url.rstrip("/")
    host = os.environ.get("KUBERNETES_SERVICE_HOST", "")
    port = os.environ.get("KUBERNETES_SERVICE_PORT", "443")
    if not host:
        raise RequestError(503, "apiserver 주소를 알 수 없습니다 (KUBERNETES_SERVICE_HOST 없음)")
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"https://{host}:{port}"


def whoami(token: str) -> str:
    """이 토큰의 주체 username 을 apiserver 에 묻는다 (토큰 자신의 권한으로 호출)."""
    url = _apiserver_url() + "/apis/authentication.k8s.io/v1/selfsubjectreviews"
    body = json.dumps(
        {"apiVersion": "authentication.k8s.io/v1", "kind": "SelfSubjectReview"}
    ).encode()
    request = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    context = None
    if url.startswith("https://"):
        context = ssl.create_default_context(
            cafile=os.environ.get("APISERVER_CA", os.path.join(SA_DIR, "ca.crt"))
        )
    try:
        with urllib.request.urlopen(request, context=context, timeout=10) as response:
            data = json.loads(response.read())
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise RequestError(401, "토큰이 유효하지 않습니다")
        raise RequestError(503, f"토큰을 확인하지 못했습니다 (apiserver HTTP {error.code})")
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise RequestError(503, f"토큰을 확인하지 못했습니다 ({error})")
    user = ((data.get("status") or {}).get("userInfo") or {}).get("username")
    return user if isinstance(user, str) else ""


def authorize(token) -> str:
    """허용된 주체의 토큰이면 username 을 돌려주고, 아니면 RequestError. 성공만 잠깐 기억한다."""
    if not isinstance(token, str) or not token.strip():
        raise RequestError(401, "token 이 없습니다")
    key = hashlib.sha256(token.encode()).hexdigest()
    now = time.monotonic()
    with _auth_lock:
        hit = _auth_cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    username = whoami(token.strip())
    if username not in ALLOWED_USERNAMES:
        raise RequestError(403, f"허용되지 않은 주체입니다: {username or '(알 수 없음)'}")
    with _auth_lock:
        for stale in [k for k, v in _auth_cache.items() if v[0] <= now]:
            del _auth_cache[stale]
        _auth_cache[key] = (now + AUTH_CACHE_SECONDS, username)
    return username


# ──────────────────────────────────────────────
# 승인 토큰 — WMS 가 Ed25519 로 서명한 "v1.<payload>.<signature>" (wms/src/lib/approval.ts)
# 실행하려는 단계의 [stepId, command] 가 payload.steps 의 그 단계 목록에 그대로 있어야 한다.
# ──────────────────────────────────────────────

_approval_key = {"raw": None, "key": None, "error": ""}


def _b64url_decode(text: str) -> bytes:
    import base64

    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _approval_public_key():
    raw = APPROVAL_PUBLIC_KEY_RAW
    if _approval_key["raw"] == raw:
        return _approval_key["key"], _approval_key["error"]
    key, error = None, ""
    if not raw:
        error = "WMS_APPROVAL_PUBLIC_KEY 가 없습니다"
    else:
        try:
            import base64

            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
            from cryptography.hazmat.primitives.serialization import load_pem_public_key

            pem = raw.encode() if "-----BEGIN" in raw else base64.b64decode(raw)
            loaded = load_pem_public_key(pem)
            if isinstance(loaded, Ed25519PublicKey):
                key = loaded
            else:
                error = "WMS_APPROVAL_PUBLIC_KEY 가 Ed25519 공개키가 아닙니다"
        except Exception as exc:  # noqa: BLE001 — 키를 못 읽으면 확인 실패로 처리
            error = f"WMS_APPROVAL_PUBLIC_KEY 를 읽지 못했습니다: {exc}"
    _approval_key.update(raw=raw, key=key, error=error)
    return key, error


def check_approval(token, phase: str, step_id, command: str, now: float = None) -> tuple:
    """(통과, 이유). 서명 · 만료 · 이 단계가 승인 목록에 있는지 본다."""
    if not isinstance(token, str) or not token:
        return False, "승인 토큰 없음"
    if not isinstance(step_id, str):
        return False, "stepId 없음"
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != "v1":
        return False, "승인 토큰 형식이 다름"
    key, error = _approval_public_key()
    if key is None:
        return False, error
    from cryptography.exceptions import InvalidSignature

    try:
        key.verify(_b64url_decode(parts[2]), f"{parts[0]}.{parts[1]}".encode())
    except (InvalidSignature, ValueError):
        return False, "서명이 맞지 않음"
    try:
        payload = json.loads(_b64url_decode(parts[1]))
    except ValueError:
        return False, "승인 토큰 내용을 읽지 못함"
    if not isinstance(payload, dict):
        return False, "승인 토큰 내용 형식이 다름"
    now = time.time() if now is None else now
    exp, iat = payload.get("exp"), payload.get("iat")
    if not isinstance(exp, (int, float)) or exp + APPROVAL_CLOCK_SKEW < now:
        return False, "승인 토큰 만료"
    if isinstance(iat, (int, float)) and iat - APPROVAL_CLOCK_SKEW > now:
        return False, "승인 토큰 발급 시각이 미래"
    steps = (payload.get("steps") or {}).get(PHASE_KEYS.get(phase, ""), [])
    approved = any(
        isinstance(s, list) and len(s) == 2 and s[0] == step_id and s[1] == command for s in steps
    )
    if not approved:
        return False, f"승인되지 않은 단계: {phase}/{step_id}"
    return True, ""


# ──────────────────────────────────────────────
# 호스트 실행
# ──────────────────────────────────────────────


def on_host(argv: list) -> list:
    """argv 를 호스트(PID 1)의 네임스페이스에서 실행하는 argv."""
    return ["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--"] + argv


def build_argv(command: str) -> list:
    """호스트 네임스페이스에서 command 를 실행하는 argv."""
    if RUN_AS_USER:
        return on_host(["runuser", "-l", RUN_AS_USER, "-c", command])
    return on_host(["sh", "-c", command])


# ──────────────────────────────────────────────
# 실행 계정 확인 — 노드에 RUN_AS_USER 가 없으면 healthz 를 실패시켜 파드를 Ready 에서 뺀다
# (SAM 은 Ready 인 에이전트만 고르므로, 그 노드의 요청은 실행하지 않고 이유를 남긴다)
# ──────────────────────────────────────────────

USERNAME_RE = re.compile(r"^[a-z_][a-z0-9_.-]{0,31}\$?$")
READY_CHECK_SECONDS = 60
_ready = {"checked": 0.0, "ok": False, "reason": "아직 확인 전"}
_ready_lock = threading.Lock()


def _host_ok(argv: list) -> bool:
    try:
        return subprocess.run(
            on_host(argv),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={"PATH": HOST_PATH, "LANG": "C.UTF-8"},
            timeout=10,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def check_ready(force: bool = False) -> tuple:
    """(준비됨, 이유). RUN_AS_USER 가 있으면 그 계정과 runuser 가 호스트에 있는지 60초마다 다시 본다."""
    now = time.monotonic()
    with _ready_lock:
        if not force and _ready["checked"] and now - _ready["checked"] < READY_CHECK_SECONDS:
            return _ready["ok"], _ready["reason"]
    if not RUN_AS_USER:
        ok, reason = True, ""
    elif not USERNAME_RE.match(RUN_AS_USER):
        ok, reason = False, f"RUN_AS_USER 값이 계정 이름 형식이 아닙니다: {RUN_AS_USER!r}"
    elif not _host_ok(["id", "-u", "--", RUN_AS_USER]):
        ok, reason = False, f"실행 계정 '{RUN_AS_USER}' 이(가) 이 노드에 없습니다"
    elif not _host_ok(["sh", "-c", "command -v runuser"]):
        ok, reason = False, "이 노드에 runuser 가 없어 RUN_AS_USER 로 실행할 수 없습니다"
    else:
        ok, reason = True, ""
    with _ready_lock:
        changed = ok != _ready["ok"] or reason != _ready["reason"]
        _ready.update(checked=now, ok=ok, reason=reason)
    if changed:
        log("readiness", ok=ok, reason=reason, runAs=RUN_AS_USER or "root")
    return ok, reason


class _Capped:
    """출력을 상한까지만 모으고 넘친 바이트 수를 센다."""

    def __init__(self, limit: int):
        self.limit = limit
        self.chunks = []
        self.size = 0
        self.dropped = 0

    def feed(self, stream) -> None:
        for chunk in iter(lambda: stream.read(65536), b""):
            room = self.limit - self.size
            if room > 0:
                part = chunk[:room]
                self.chunks.append(part)
                self.size += len(part)
                self.dropped += len(chunk) - len(part)
            else:
                self.dropped += len(chunk)

    def text(self) -> str:
        body = b"".join(self.chunks).decode("utf-8", errors="replace")
        if self.dropped:
            body += f"\n…(출력이 길어 {self.dropped}바이트를 잘라냄)"
        return body


def run_on_host(command: str, timeout: int) -> dict:
    started = time.monotonic()
    out, err = _Capped(MAX_OUTPUT_BYTES), _Capped(MAX_OUTPUT_BYTES)
    try:
        proc = subprocess.Popen(
            build_argv(command),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={"PATH": HOST_PATH, "LANG": "C.UTF-8", "HOME": "/root"},
            start_new_session=True,
        )
    except OSError as error:
        return {
            "status": "FAILED",
            "stdout": "",
            "stderr": f"실행하지 못했습니다: {error}",
            "exitCode": 127,
            "durationSeconds": round(time.monotonic() - started, 3),
            "node": NODE_NAME,
        }

    readers = [
        threading.Thread(target=out.feed, args=(proc.stdout,), daemon=True),
        threading.Thread(target=err.feed, args=(proc.stderr,), daemon=True),
    ]
    for reader in readers:
        reader.start()

    timed_out = False
    try:
        code = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        code = proc.wait()
    for reader in readers:
        reader.join(timeout=5)

    stderr = err.text()
    if timed_out:
        code = 124
        stderr = f"{stderr}\n" if stderr else ""
        stderr += f"command timeout after {timeout}s"
    elif code < 0:
        code = 128 - code  # 시그널로 끝나면 셸 관례대로 128+N
    return {
        "status": "SUCCESS" if code == 0 else "FAILED",
        "stdout": out.text(),
        "stderr": stderr,
        "exitCode": code,
        "durationSeconds": round(time.monotonic() - started, 3),
        "node": NODE_NAME,
    }


# ──────────────────────────────────────────────
# 요청 처리
# ──────────────────────────────────────────────


def handle_run(body: dict) -> dict:
    if not isinstance(body, dict):
        raise RequestError(400, "JSON 객체가 아닙니다")
    command = body.get("command")
    if not isinstance(command, str) or not command.strip():
        raise RequestError(400, "command 가 없습니다")
    if len(command) > MAX_COMMAND_LENGTH:
        raise RequestError(400, f"command 가 너무 깁니다 (최대 {MAX_COMMAND_LENGTH}자)")
    phase = body.get("phase", "action")
    if phase not in PHASES:
        raise RequestError(400, f"phase 는 {sorted(PHASES)} 중 하나여야 합니다")
    timeout = body.get("timeoutSec", DEFAULT_TIMEOUT)
    if not isinstance(timeout, int) or isinstance(timeout, bool) or not 1 <= timeout <= MAX_TIMEOUT:
        raise RequestError(400, f"timeoutSec 는 1~{MAX_TIMEOUT} 정수여야 합니다")

    caller = authorize(body.get("token"))

    ready, reason = check_ready()
    if not ready:
        raise RequestError(503, reason)

    if APPROVAL_MODE != "off":
        step_id = body.get("stepId")
        approved, why = check_approval(body.get("approval"), phase, step_id, command)
        if approved:
            log("approval_ok", phase=phase, stepId=step_id)
        elif APPROVAL_MODE == "enforce":
            log("approval_rejected", phase=phase, stepId=step_id, reason=why)
            raise RequestError(403, f"승인되지 않은 실행입니다: {why}")
        else:
            log("approval_check_failed", phase=phase, stepId=step_id, reason=why, mode="log")

    if not _slots.acquire(blocking=False):
        raise RequestError(429, f"동시에 실행할 수 있는 명령은 {MAX_CONCURRENT}개입니다")
    try:
        log("run_started", caller=caller, phase=phase, command=command[:300])
        result = run_on_host(command, timeout)
    finally:
        _slots.release()
    log(
        "run_finished",
        caller=caller,
        phase=phase,
        exitCode=result["exitCode"],
        durationSeconds=result["durationSeconds"],
    )
    return result


class _Handler(BaseHTTPRequestHandler):
    server_version = "node-action-agent/1.0"
    # 요청을 보내다 멈춘 연결이 처리 스레드를 붙잡지 않게 (명령 실행 중에는 소켓을 쓰지 않으므로 영향 없음)
    timeout = 30

    def _read_body(self) -> bytes:
        """Content-Length 또는 chunked 본문을 MAX_BODY_BYTES 까지 읽는다.
        kubectl create --raw … -f - 는 길이를 모르는 stdin 을 보내므로 Content-Length 없이 chunked 로 온다
        (apiserver pods/proxy 를 거쳐도 그대로)."""
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            data = bytearray()
            while True:
                line = self.rfile.readline(1024)
                if not line:
                    raise RequestError(400, "본문을 끝까지 받지 못했습니다")
                try:
                    size = int(line.split(b";", 1)[0].strip(), 16)
                except ValueError:
                    raise RequestError(400, "chunked 본문 형식이 올바르지 않습니다")
                if size == 0:
                    while self.rfile.readline(1024) not in (b"\r\n", b"\n", b""):
                        pass  # trailer 는 쓰지 않는다
                    break
                if size < 0 or len(data) + size > MAX_BODY_BYTES:
                    raise RequestError(400, f"본문이 너무 큽니다 (최대 {MAX_BODY_BYTES}바이트)")
                chunk = self.rfile.read(size)
                if len(chunk) != size:
                    raise RequestError(400, "본문을 끝까지 받지 못했습니다")
                data += chunk
                self.rfile.readline(1024)  # 조각 끝의 CRLF
            if not data:
                raise RequestError(400, "본문이 비어 있습니다")
            return bytes(data)

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BODY_BYTES:
            raise RequestError(400, f"본문 크기가 올바르지 않습니다 (1~{MAX_BODY_BYTES}바이트)")
        return self.rfile.read(length)

    def _write(self, status: int, obj: dict) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?")[0] == "/healthz":
            ready, reason = check_ready()
            body = {"ok": ready, "node": NODE_NAME, "runAs": RUN_AS_USER or "root"}
            if not ready:
                body["reason"] = reason
            self._write(200 if ready else 503, body)
        else:
            self._write(404, {"error": "not found"})

    def do_POST(self):
        if self.path.split("?")[0] != "/v1/run":
            self._write(404, {"error": "not found"})
            return
        try:
            raw = self._read_body()
            try:
                body = json.loads(raw)
            except ValueError:
                raise RequestError(400, "JSON 을 읽지 못했습니다")
            self._write(200, handle_run(body))
        except RequestError as error:
            log("run_rejected", status=error.status, reason=error.message)
            self._write(error.status, {"error": error.message})
        except Exception as error:  # noqa: BLE001 — 에이전트가 죽지 않게 마지막 방어
            log("run_error", reason=repr(error))
            self._write(500, {"error": "internal error"})

    def log_message(self, fmt, *args):  # 기본 접근 로그 대신 위의 JSON 로그만 남긴다
        pass


def main() -> None:
    log(
        "agent_started",
        port=AGENT_PORT,
        runAs=RUN_AS_USER or "root",
        allowed=sorted(ALLOWED_USERNAMES),
        maxConcurrent=MAX_CONCURRENT,
        approvalMode=APPROVAL_MODE,
    )
    if APPROVAL_MODE != "off":
        _, key_error = _approval_public_key()
        if key_error:
            log("approval_key_error", reason=key_error, mode=APPROVAL_MODE)
    check_ready(force=True)
    server = ThreadingHTTPServer(("0.0.0.0", AGENT_PORT), _Handler)
    server.daemon_threads = True
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    sys.exit(main())
