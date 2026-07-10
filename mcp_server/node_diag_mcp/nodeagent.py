"""
node-diag-agent 호출기 (Kubernetes API server proxy 경유)
========================================================
알람이 난 '특정 노드'의 node-diag-agent Pod 에 도달하기 위한 모듈.

왜 API server proxy 인가:
  agent 는 DaemonSet(노드당 1개)이라 클러스터당 엔드포인트가 하나로 고정되지 않는다.
  노드마다 IP 를 관리하거나 NodePort/SSH 를 여는 대신, 이미 보유한 read-only kubeconfig 로
  Kubernetes API server 의 pods/proxy 서브리소스를 통해 대상 노드의 agent Pod 로 요청을 전달한다.
    GET {apiUrl}/api/v1/namespaces/<ns>/pods/<pod>/proxy/<subpath>
  → 노드 private IP 여도 되고, agent 에 외부 포트를 열 필요도 없다. 접근 통제는 RBAC 가 한다.

k8s_mcp 와 동일하게 고객사 접속정보로 임시 kubeconfig 를 만들어 `kubectl` 을 실행한다.
"""

import os
import sys
import json
import base64
import subprocess
import logging

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from k8s_mcp.kubeconfig import temp_kubeconfig

logger = logging.getLogger(__name__)

# agent DaemonSet 이 배포된 위치 (배포 매니페스트와 일치해야 함)
AGENT_NAMESPACE = os.environ.get("NODE_DIAG_NAMESPACE", "monitoring")
AGENT_LABEL = os.environ.get("NODE_DIAG_LABEL", "app=node-diag-agent")
# agent 컨테이너 수신 포트. API server proxy 는 포트를 명시하지 않으면 80 으로 붙으므로
# pods/<pod>:<port>/proxy 형태로 반드시 포트를 지정해야 한다 (agent 는 9101 에서 listen).
AGENT_PORT = os.environ.get("NODE_DIAG_AGENT_PORT", "9101")


class NodeAgentError(Exception):
    """agent 조회/호출 실패. tool 핸들러가 사용자에게 그대로 노출해도 되는 메시지."""


def _kubectl(k8s_conn: dict, args: list, timeout: int = 30) -> str:
    """고객사 접속정보로 임시 kubeconfig 를 만들어 kubectl 을 실행하고 stdout 을 반환."""
    with temp_kubeconfig(k8s_conn) as kubeconfig_path:
        cmd = ["kubectl", "--kubeconfig", kubeconfig_path] + args
        logger.info("kubectl %s", " ".join(args))
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise NodeAgentError(f"kubectl 이 {timeout}s 안에 끝나지 않았습니다.")
        except FileNotFoundError:
            raise NodeAgentError("kubectl 을 찾을 수 없습니다.")
        if result.returncode != 0:
            raise NodeAgentError(f"kubectl 오류: {result.stderr.strip()}")
        return result.stdout.strip()


def list_agent_nodes(k8s_conn: dict) -> list:
    """agent Pod 가 Running 인 노드 목록을 반환한다 (어느 노드를 진단할 수 있는지 확인용)."""
    args = ["get", "pods", "-n", AGENT_NAMESPACE, "-l", AGENT_LABEL, "-o", "json"]
    data = json.loads(_kubectl(k8s_conn, args))
    nodes = []
    for item in data.get("items", []):
        spec = item.get("spec", {})
        status = item.get("status", {})
        nodes.append({
            "node": spec.get("nodeName"),
            "pod": item.get("metadata", {}).get("name"),
            "phase": status.get("phase"),
            "ready": any(
                c.get("type") == "Ready" and c.get("status") == "True"
                for c in status.get("conditions", [])
            ),
        })
    return nodes


def _find_pod_on_node(k8s_conn: dict, node: str) -> str:
    """대상 노드에서 실행 중인 agent Pod 이름을 찾는다."""
    if not node or not str(node).strip():
        raise NodeAgentError(
            "node 인자는 필수입니다 (진단할 노드 이름). "
            "list_diag_nodes 로 진단 가능한 노드 목록을 먼저 확인하세요."
        )
    node = str(node).strip()
    args = [
        "get", "pods", "-n", AGENT_NAMESPACE, "-l", AGENT_LABEL,
        "--field-selector", f"spec.nodeName={node}", "-o", "json",
    ]
    data = json.loads(_kubectl(k8s_conn, args))
    items = data.get("items", [])
    if not items:
        raise NodeAgentError(
            f"노드 '{node}' 에서 node-diag-agent Pod 를 찾지 못했습니다. "
            f"agent DaemonSet 이 배포됐는지, 노드 이름이 정확한지 확인하세요 "
            f"(namespace={AGENT_NAMESPACE}, label={AGENT_LABEL})."
        )
    # Running 우선 선택
    for it in items:
        if it.get("status", {}).get("phase") == "Running":
            return it["metadata"]["name"]
    return items[0]["metadata"]["name"]


def call_agent(k8s_conn: dict, node: str, subpath: str, params: dict = None,
               timeout: int = 40) -> dict:
    """
    대상 노드의 agent 엔드포인트를 API server proxy 로 호출하고 JSON 응답을 반환한다.

    subpath: "df" | "du" | "topfiles" | "deleted"
    params : 쿼리 파라미터 dict (예: {"path": "/var/log", "depth": 1})
    """
    pod = _find_pod_on_node(k8s_conn, node)
    # 파라미터는 쿼리스트링이 아니라 base64url 경로 세그먼트로 넘긴다.
    #   kube-apiserver 는 URL 에 인코딩된 슬래시(%2F)가 있으면 400 으로 거절하는데, path 인자는
    #   항상 '/' 로 시작하므로 쿼리(?path=/...)로 보내면 늘 걸린다. base64url 은 '/'·'?'·'&' 를
    #   포함하지 않아 pods/proxy 를 그대로 통과한다.
    if params:
        blob = base64.urlsafe_b64encode(
            json.dumps(params, separators=(",", ":")).encode("utf-8")
        ).decode("ascii").rstrip("=")
        subpath = f"{subpath}/{blob}"
    # 포트 명시 필수: 미지정 시 API server proxy 는 80 으로 붙는다.
    raw_path = f"/api/v1/namespaces/{AGENT_NAMESPACE}/pods/{pod}:{AGENT_PORT}/proxy/{subpath}"

    out = _kubectl(k8s_conn, ["get", "--raw", raw_path], timeout=timeout)
    try:
        result = json.loads(out)
    except json.JSONDecodeError:
        raise NodeAgentError(f"agent 응답을 파싱할 수 없습니다: {out[:300]}")
    if isinstance(result, dict) and result.get("error"):
        raise NodeAgentError(f"agent 오류: {result['error']}")
    return result
