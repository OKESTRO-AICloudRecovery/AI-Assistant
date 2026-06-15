"""
임시 kubeconfig 생성
====================
고객사별 k8s 접속정보(apiUrl + Bearer token + CA)로 kubectl 이 쓸 수 있는
임시 kubeconfig 파일을 만든다. 호출이 끝나면 파일을 즉시 삭제한다.

이렇게 하면 기존 kubectl 기반 tool 로직(list_pods/get_pod_logs/...)을 그대로 두고도
멀티테넌트로 동작한다.
"""

import os
import base64
import tempfile
import contextlib


def _ca_to_b64(ca: str) -> str:
    """
    certificate-authority-data 는 'base64-encoded PEM' 이어야 한다.
    WMS 는 사용자가 PEM 또는 base64(PEM) 어느 쪽으로 붙여넣어도 저장하므로 둘 다 받아준다.
      - PEM('-----BEGIN' 시작) → base64 인코딩
      - 그 외 → 이미 base64(PEM) 로 간주하고 그대로 사용
    """
    t = (ca or "").strip()
    if t.startswith("-----BEGIN"):
        return base64.b64encode(t.encode("utf-8")).decode("ascii")
    return t


def _render(k8s: dict) -> str:
    """k8s 접속정보 dict → kubeconfig YAML 문자열."""
    api_url = k8s["apiUrl"]
    token = k8s["token"]
    ca = k8s.get("ca")
    insecure = bool(k8s.get("insecure"))

    if insecure or not ca:
        tls_line = "      insecure-skip-tls-verify: true"
    else:
        tls_line = f"      certificate-authority-data: {_ca_to_b64(ca)}"

    # 토큰은 YAML 특수문자가 없는 JWT 라 따옴표 불필요.
    lines = [
        "apiVersion: v1",
        "kind: Config",
        "clusters:",
        "  - name: target",
        "    cluster:",
        f"      server: {api_url}",
        tls_line,
        "contexts:",
        "  - name: mcp",
        "    context:",
        "      cluster: target",
        "      user: mcp",
        "current-context: mcp",
        "users:",
        "  - name: mcp",
        "    user:",
        f"      token: {token}",
    ]
    return "\n".join(lines) + "\n"


@contextlib.contextmanager
def temp_kubeconfig(k8s: dict):
    """
    임시 kubeconfig 파일을 만들고 그 경로를 yield 한다. 종료 시 삭제.

    사용:
        with temp_kubeconfig(conn["k8s"]) as kubeconfig_path:
            client = KubeClient(kubeconfig=kubeconfig_path)
            ...
    """
    fd, path = tempfile.mkstemp(prefix="mcp-kubeconfig-", suffix=".yaml")
    try:
        os.write(fd, _render(k8s).encode("utf-8"))
        os.close(fd)
        os.chmod(path, 0o600)
        yield path
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
