#!/usr/bin/env python3
"""
Kubernetes MCP Server for Incident Response (read-only)
=======================================================
클라우드 장애 대응 전주기 자동화를 위한 Kubernetes MCP 서버.

⚠️ 이 서버는 "관찰(read-only) 전용"이다.
   실제 조치(명령 실행)는 MCP가 아니라 SAM(Solution Action Module)이
   별도의 조치용 계정(sam-actor)으로 대상 클러스터의 apiserver 를 거쳐 수행한다:
     - solution_type="k8s"  → SAM 안에서 kubectl 로 apiserver 호출
     - solution_type="node" → apiserver pods/proxy 를 거쳐 그 노드의 node-action-agent 가 실행
   따라서 기존의 exec_pod_command(Pod 내 명령 실행) Tool은 제거되었다.

장애 원인 분석/검증에 특화된 읽기 전용 Tool:
  - list_pods            : Pod 목록 및 상태 조회
  - get_pod_logs         : Pod 로그 조회
  - describe_resource    : 리소스 상세 정보 조회
  - get_node_status      : 노드 상태 및 리소스 사용량 조회
  - get_events           : 클러스터 이벤트 조회

사용법 (HTTP, n8n과 다른 호스트 권장):
    export KUBECONFIG=~/.kube/config
    python k8s_mcp/server.py --http --port 8083

사용법 (stdio):
    python k8s_mcp/server.py --stdio
"""

import os
import sys
import json
import subprocess
import logging
import contextlib
from datetime import datetime

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from common.mcp_server import MCPServer, Tool, ToolParameter, serve_from_cli
from common.cluster_conn import load_cluster_conn, require_backend
from k8s_mcp.kubeconfig import temp_kubeconfig

logging.basicConfig(level=logging.INFO, stream=sys.stderr)
logger = logging.getLogger(__name__)

# 이 서버의 기본 HTTP 포트
DEFAULT_PORT = 8083


class KubeClient:
    """
    kubectl 래퍼 클라이언트 (읽기 전용 조회에만 사용).

    Kubernetes Python 클라이언트 대신 kubectl을 사용하는 이유:
    1. 라즈베리파이 k3s 환경에서 추가 의존성 없이 동작
    2. kubeconfig 인증을 그대로 활용
    3. 데모에서 kubectl 명령어와 동일한 결과 보장
    """

    def __init__(self, k8s_conn: dict):
        # k8s_conn: {"apiUrl", "token", "ca", "insecure"} — 고객사별 접속정보
        self.k8s_conn = k8s_conn

    def _kubectl(self, args: list, timeout: int = 30) -> str:
        """고객사 접속정보로 임시 kubeconfig 를 만들어 kubectl 을 실행하고 결과를 반환."""
        with temp_kubeconfig(self.k8s_conn) as kubeconfig_path:
            cmd = ["kubectl", "--kubeconfig", kubeconfig_path]
            cmd.extend(args)

            # 토큰 노출 방지를 위해 kubeconfig 경로는 로그에 남기지 않는다.
            logger.info(f"Executing: kubectl {' '.join(args)}")
            try:
                result = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                )
                if result.returncode != 0:
                    raise RuntimeError(f"kubectl error: {result.stderr.strip()}")
                return result.stdout.strip()
            except subprocess.TimeoutExpired:
                raise RuntimeError(f"kubectl command timed out after {timeout}s")
            except FileNotFoundError:
                raise RuntimeError("kubectl not found. Please install kubectl.")

    def _kubectl_json(self, args: list) -> dict:
        """kubectl 명령 실행 후 JSON 파싱"""
        output = self._kubectl(args + ["-o", "json"])
        return json.loads(output)


# 모든 tool 의 첫 파라미터: 어느 고객사 클러스터를 조회할지.
CLUSTER_PARAM = ToolParameter(
    name="cluster",
    type="string",
    description="조회할 고객사 클러스터명 (WMS 에 등록된 이름이자 알람의 cluster 라벨).",
)

# 고객사 격리용. 고객사는 WMS 계정으로 나뉘므로, 같은 cluster 이름이 여러 계정에 있을 수 있다.
# n8n 이 알람/웹훅에서 받은 계정 식별자를 넘기면 그 고객사로 한정한다 (단일 고객사면 생략 가능).
ACCOUNT_PARAM = ToolParameter(
    name="account",
    type="string",
    description="고객사 계정 ID (WMS 로그인 ID = nodes.owner_id). 같은 cluster 이름이 여러 고객사에 있을 때 격리용. 단일 고객사면 생략 가능.",
    required=False,
)


def create_server() -> MCPServer:
    """장애 대응 특화 Kubernetes MCP 서버 생성 (read-only, 멀티테넌트)"""

    server = MCPServer(
        name="k8s-incident-mcp",
        version="2.0.0",
        description="클라우드 장애 대응을 위한 Kubernetes MCP 서버 (읽기 전용, 고객사별 backend)",
    )

    def _client(cluster: str, account: str = None) -> KubeClient:
        """cluster(+account) 인자로 해당 고객사의 KubeClient(임시 kubeconfig 기반)를 만든다.
        K8s 가 등록되지 않은 대상(예: docker compose 인프라)이면 명확한 에러."""
        k8s = require_backend(load_cluster_conn(cluster, account), "k8s")
        return KubeClient(k8s)

    # ── Tool 1: Pod 목록 조회 ──
    def list_pods(cluster: str, namespace: str = "", label_selector: str = "", account: str = None) -> dict:
        """Pod 목록과 상태를 조회한다."""
        client = _client(cluster, account)
        args = ["get", "pods"]
        if namespace:
            args.extend(["-n", namespace])
        else:
            args.append("--all-namespaces")
        if label_selector:
            args.extend(["-l", label_selector])

        result = client._kubectl_json(args)
        items = result.get("items", [])

        pods = []
        for pod in items:
            metadata = pod.get("metadata", {})
            status = pod.get("status", {})
            container_statuses = status.get("containerStatuses", [])

            pods.append({
                "name": metadata.get("name"),
                "namespace": metadata.get("namespace"),
                "phase": status.get("phase"),
                "node": pod.get("spec", {}).get("nodeName", ""),
                "ready": all(
                    cs.get("ready", False) for cs in container_statuses
                ) if container_statuses else False,
                "restarts": sum(
                    cs.get("restartCount", 0) for cs in container_statuses
                ),
                "age": metadata.get("creationTimestamp", ""),
                "containers": [
                    {
                        "name": cs.get("name"),
                        "ready": cs.get("ready"),
                        "restart_count": cs.get("restartCount"),
                        "state": list(cs.get("state", {}).keys())[0]
                        if cs.get("state") else "unknown",
                    }
                    for cs in container_statuses
                ],
            })

        return {"total_pods": len(pods), "pods": pods}

    server.register_tool(Tool(
        name="list_pods",
        description=(
            "Kubernetes Pod 목록과 상태를 조회합니다. "
            "namespace, label 필터링을 지원합니다. "
            "장애 발생 시 영향받는 Pod를 식별하는 데 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="namespace", type="string", description="Kubernetes namespace (빈 문자열이면 전체)", required=False),
            ToolParameter(name="label_selector", type="string", description="레이블 셀렉터 (예: app=disk-fill-demo)", required=False),
        ],
        handler=list_pods,
    ))

    # ── Tool 2: Pod 로그 조회 ──
    def get_pod_logs(
        cluster: str,
        pod_name: str,
        namespace: str = "default",
        container: str = "",
        tail_lines: int = 100,
        since_minutes: int = 0,
        account: str = None,
    ) -> dict:
        """Pod 로그를 조회한다."""
        client = _client(cluster, account)
        args = ["logs", pod_name, "-n", namespace, f"--tail={tail_lines}"]
        if container:
            args.extend(["-c", container])
        if since_minutes > 0:
            args.extend([f"--since={since_minutes}m"])

        output = client._kubectl(args)
        lines = output.split("\n") if output else []

        return {
            "pod": pod_name,
            "namespace": namespace,
            "total_lines": len(lines),
            "logs": lines,
        }

    server.register_tool(Tool(
        name="get_pod_logs",
        description=(
            "특정 Pod의 로그를 조회합니다. "
            "tail 라인 수, 시간 범위, 컨테이너 지정이 가능합니다. "
            "장애 원인 분석 시 Pod 레벨의 로그를 확인할 때 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="pod_name", type="string", description="Pod 이름"),
            ToolParameter(name="namespace", type="string", description="namespace (기본 default)", required=False),
            ToolParameter(name="container", type="string", description="컨테이너 이름 (멀티 컨테이너 Pod)", required=False),
            ToolParameter(name="tail_lines", type="integer", description="마지막 N줄 (기본 100)", required=False),
            ToolParameter(name="since_minutes", type="integer", description="최근 N분간의 로그", required=False),
        ],
        handler=get_pod_logs,
    ))

    # ── Tool 3: 리소스 상세 정보 ──
    def describe_resource(
        cluster: str,
        resource_type: str,
        resource_name: str,
        namespace: str = "default",
        account: str = None,
    ) -> dict:
        """Kubernetes 리소스의 상세 정보를 조회한다."""
        client = _client(cluster, account)
        args = ["describe", resource_type, resource_name, "-n", namespace]
        output = client._kubectl(args)
        return {
            "resource_type": resource_type,
            "resource_name": resource_name,
            "namespace": namespace,
            "description": output,
        }

    server.register_tool(Tool(
        name="describe_resource",
        description=(
            "Kubernetes 리소스(Pod, Node, Service 등)의 상세 정보를 조회합니다. "
            "kubectl describe와 동일한 출력을 제공합니다. "
            "장애 원인 분석 시 이벤트, 조건, 설정 등을 확인할 때 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="resource_type", type="string", description="리소스 유형 (pod, node, svc, deploy 등)"),
            ToolParameter(name="resource_name", type="string", description="리소스 이름"),
            ToolParameter(name="namespace", type="string", description="namespace (기본 default)", required=False),
        ],
        handler=describe_resource,
    ))

    # ── Tool 4: 노드 상태 조회 ──
    def get_node_status(cluster: str, node_name: str = "", account: str = None) -> dict:
        """노드 상태 및 조건을 조회한다."""
        client = _client(cluster, account)
        args = ["get", "nodes"]
        if node_name:
            args.append(node_name)

        result = client._kubectl_json(args)

        # 단일 노드 조회 시 items가 아닌 직접 반환될 수 있음
        if "items" in result:
            items = result["items"]
        else:
            items = [result]

        nodes = []
        for node in items:
            metadata = node.get("metadata", {})
            status = node.get("status", {})
            conditions = status.get("conditions", [])

            # 주요 조건만 추출
            condition_map = {}
            for cond in conditions:
                condition_map[cond.get("type")] = {
                    "status": cond.get("status"),
                    "reason": cond.get("reason", ""),
                    "message": cond.get("message", ""),
                    "last_transition": cond.get("lastTransitionTime", ""),
                }

            # 리소스 capacity/allocatable
            capacity = status.get("capacity", {})
            allocatable = status.get("allocatable", {})

            nodes.append({
                "name": metadata.get("name"),
                "labels": metadata.get("labels", {}),
                "conditions": condition_map,
                "is_ready": condition_map.get("Ready", {}).get("status") == "True",
                "capacity": {
                    "cpu": capacity.get("cpu"),
                    "memory": capacity.get("memory"),
                    "pods": capacity.get("pods"),
                    "ephemeral_storage": capacity.get("ephemeral-storage"),
                },
                "allocatable": {
                    "cpu": allocatable.get("cpu"),
                    "memory": allocatable.get("memory"),
                    "pods": allocatable.get("pods"),
                },
                "os_image": status.get("nodeInfo", {}).get("osImage", ""),
                "kubelet_version": status.get("nodeInfo", {}).get("kubeletVersion", ""),
            })

        return {"total_nodes": len(nodes), "nodes": nodes}

    server.register_tool(Tool(
        name="get_node_status",
        description=(
            "Kubernetes 노드의 상태, 조건(Ready/DiskPressure/MemoryPressure 등), "
            "리소스 용량을 조회합니다. 특정 노드 이름을 지정하거나, "
            "빈 문자열이면 전체 노드를 조회합니다. "
            "장애 영향 범위 파악 및 노드 레벨 문제 진단에 활용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="node_name", type="string", description="노드 이름 (빈 문자열이면 전체)", required=False),
        ],
        handler=get_node_status,
    ))

    # ── Tool 5: 클러스터 이벤트 조회 ──
    def get_events(cluster: str, namespace: str = "", event_type: str = "", account: str = None) -> dict:
        """클러스터 이벤트를 조회한다. 장애 전후 이벤트 타임라인 구성용."""
        client = _client(cluster, account)
        args = ["get", "events", "--sort-by=.metadata.creationTimestamp"]
        if namespace:
            args.extend(["-n", namespace])
        else:
            args.append("--all-namespaces")
        if event_type:
            args.extend([f"--field-selector=type={event_type}"])

        result = client._kubectl_json(args)
        items = result.get("items", [])

        events = []
        for evt in items[-50:]:  # 최근 50개만
            metadata = evt.get("metadata", {})
            events.append({
                "type": evt.get("type"),
                "reason": evt.get("reason"),
                "message": evt.get("message"),
                "namespace": metadata.get("namespace", ""),
                "involved_object": {
                    "kind": evt.get("involvedObject", {}).get("kind", ""),
                    "name": evt.get("involvedObject", {}).get("name", ""),
                },
                "count": evt.get("count", 1),
                "first_timestamp": evt.get("firstTimestamp"),
                "last_timestamp": evt.get("lastTimestamp"),
            })

        return {"total_events": len(events), "events": events}

    server.register_tool(Tool(
        name="get_events",
        description=(
            "Kubernetes 클러스터 이벤트(Warning/Normal)를 조회합니다. "
            "최근 50개의 이벤트를 시간순으로 반환합니다. "
            "장애 전후의 이벤트 타임라인을 구성하여 근본 원인을 추적할 때 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="namespace", type="string", description="namespace (빈 문자열이면 전체)", required=False),
            ToolParameter(name="event_type", type="string", description="이벤트 유형 필터 (Warning / Normal)", required=False,
                         enum=["Warning", "Normal", ""]),
        ],
        handler=get_events,
    ))

    # (멀티테넌트 전환으로 cluster 인자가 필요해진 Resource 는 제거 —
    #  동일 정보는 get_node_status(cluster) 로 cluster 별 조회한다.)

    return server


if __name__ == "__main__":
    serve_from_cli(create_server(), DEFAULT_PORT)
