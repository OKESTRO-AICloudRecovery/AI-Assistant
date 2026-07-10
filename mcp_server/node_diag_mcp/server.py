#!/usr/bin/env python3
"""
Node Diagnostics MCP Server for Incident Response (read-only)
=============================================================
diskAlmostFull 등 "노드 파일시스템 상태"가 원인인 장애에서, 로그·메트릭만으로는 안 보이는
'현재 상태'를 확인하기 위한 MCP 서버.

기존 3종 MCP 와의 관계:
  - prometheus-mcp : 어느 마운트가 몇 % 찼는지, 언제부터 늘었는지 (df 수준 + 추이)
  - loki-mcp       : 로그로 남은 사건 (왜 그런 로그가 쏟아졌는지)
  - k8s-mcp        : 어느 Pod 에 귀속되는지 (read-only kubectl)
  - node-diag-mcp  : ★ 어느 디렉터리/파일이 용량을 먹는지(du), inode 고갈(df -i),
                       삭제됐지만 열려있어 공간이 안 도는 파일(deleted-but-open)

동작 방식:
  각 노드에 배포된 node-diag-agent(read-only DaemonSet)를, Kubernetes API server 의
  pods/proxy 를 경유해 호출한다. 접속정보는 다른 MCP 와 동일하게 cluster(+account) 인자로
  WMS DB 에서 조회한 k8s backend(apiUrl+token)를 재사용한다.

사용법 (HTTP):
    export DATABASE_URL=postgresql://...    # WMS 와 동일
    export CLUSTER_SECRET_KEY=...           # WMS 와 동일 (없으면 AUTH_SECRET)
    python node_diag_mcp/server.py --http --port 8084
    # 각 tool 호출 시 arguments 에 cluster=<고객사명>, node=<노드명> 을 넣는다.
"""

import os
import sys
import logging

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from common.mcp_server import MCPServer, Tool, ToolParameter, serve_from_cli
from common.cluster_conn import load_cluster_conn, require_backend
from node_diag_mcp.nodeagent import call_agent, list_agent_nodes

logging.basicConfig(level=logging.INFO, stream=sys.stderr)
logger = logging.getLogger(__name__)

DEFAULT_PORT = 8084


# 모든 tool 의 첫 파라미터: 어느 고객사 클러스터를 조회할지.
CLUSTER_PARAM = ToolParameter(
    name="cluster",
    type="string",
    description="조회할 고객사 클러스터명 (WMS 에 등록된 이름이자 알람의 cluster 라벨).",
)

ACCOUNT_PARAM = ToolParameter(
    name="account",
    type="string",
    description="고객사 계정 ID (WMS 로그인 ID = nodes.owner_id). 같은 cluster 이름이 여러 고객사에 있을 때 격리용. 단일 고객사면 생략 가능.",
    required=False,
)

# 진단 대상 노드. 알람의 node/instance 라벨에서 얻는다. list_diag_nodes 로 목록 확인 가능.
NODE_PARAM = ToolParameter(
    name="node",
    type="string",
    description="진단할 Kubernetes 노드 이름 (알람의 node 라벨). list_diag_nodes 로 진단 가능한 노드 목록을 확인할 수 있다.",
)


def create_server() -> MCPServer:
    server = MCPServer(
        name="node-diag-incident-mcp",
        version="1.0.0",
        description="노드 파일시스템 상태 진단 MCP 서버 (read-only, agent proxy 경유)",
    )

    def _k8s(cluster: str, account: str = None) -> dict:
        """cluster(+account) → 해당 고객사의 k8s backend(apiUrl+token). agent proxy 인증에 재사용."""
        return require_backend(load_cluster_conn(cluster, account), "k8s")

    # ── Tool 1: 진단 가능한 노드 목록 ──
    def list_diag_nodes(cluster: str, account: str = None) -> dict:
        """node-diag-agent 가 떠 있는 노드 목록을 반환한다."""
        nodes = list_agent_nodes(_k8s(cluster, account))
        return {"cluster": cluster, "count": len(nodes), "nodes": nodes}

    server.register_tool(Tool(
        name="list_diag_nodes",
        description=(
            "node-diag-agent(진단 모듈)가 실행 중인 노드 목록을 조회합니다. "
            "다른 진단 tool 의 node 인자에 넣을 수 있는 유효한 노드 이름을 확인할 때 사용합니다."
        ),
        parameters=[CLUSTER_PARAM, ACCOUNT_PARAM],
        handler=list_diag_nodes,
    ))

    # ── Tool 2: 파일시스템 사용률 + inode (df / df -i) ──
    def filesystem_usage(cluster: str, node: str, account: str = None) -> dict:
        """노드의 파일시스템별 용량/사용률과 inode 사용률을 조회한다 (사용률 높은 순)."""
        result = call_agent(_k8s(cluster, account), node, "df")
        return result

    server.register_tool(Tool(
        name="filesystem_usage",
        description=(
            "노드의 파일시스템별 사용률과 inode 사용률을 조회합니다 (df + df -i 상당). "
            "diskAlmostFull 시 '어느 마운트가 꽉 찼는지', '용량은 남았는데 inode 가 고갈됐는지'를 "
            "가장 먼저 확인하는 도구입니다. 결과는 사용률 높은 순으로 정렬됩니다."
        ),
        parameters=[CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM],
        handler=filesystem_usage,
    ))

    # ── Tool 3: 디렉터리 용량 분해 (du) ──
    def disk_usage(cluster: str, node: str, path: str = "/", depth: int = 1, account: str = None) -> dict:
        """지정 경로 하위의 디렉터리 용량을 분해한다 (du --max-depth, 용량 큰 순)."""
        result = call_agent(
            _k8s(cluster, account), node, "du",
            {"path": path or "/", "depth": int(depth)},
        )
        return result

    server.register_tool(Tool(
        name="disk_usage",
        description=(
            "노드의 특정 경로 하위 디렉터리 용량을 분해합니다 (du --max-depth). "
            "filesystem_usage 로 꽉 찬 마운트를 찾은 뒤, 그 경로(예: /var, /var/lib/docker)를 "
            "depth 를 늘려가며 파고들어 '무엇이 용량을 먹는지'를 지목하는 핵심 도구입니다. "
            "경로는 노드의 실제 절대경로, depth 는 1~4."
        ),
        parameters=[
            CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM,
            ToolParameter(name="path", type="string", description="분해할 절대경로 (기본 '/')", required=False),
            ToolParameter(name="depth", type="integer", description="탐색 깊이 1~4 (기본 1)", required=False),
        ],
        handler=disk_usage,
    ))

    # ── Tool 4: 가장 큰 파일 ──
    def largest_files(cluster: str, node: str, path: str = "/", top: int = 20, account: str = None) -> dict:
        """지정 경로 하위에서 가장 큰 파일들을 조회한다."""
        result = call_agent(
            _k8s(cluster, account), node, "topfiles",
            {"path": path or "/", "top": int(top)},
        )
        return result

    server.register_tool(Tool(
        name="largest_files",
        description=(
            "노드의 특정 경로 하위에서 가장 큰 '파일'들을 조회합니다 (top N). "
            "disk_usage 로 문제 디렉터리를 좁힌 뒤, 그 안에서 단일 거대 파일(로테이션 안 된 로그, "
            "코어덤프 등)을 지목할 때 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM,
            ToolParameter(name="path", type="string", description="탐색할 절대경로 (기본 '/')", required=False),
            ToolParameter(name="top", type="integer", description="상위 N개 (기본 20, 최대 100)", required=False),
        ],
        handler=largest_files,
    ))

    # ── Tool 5: 삭제됐지만 열려있는 파일 ──
    def open_deleted_files(cluster: str, node: str, account: str = None) -> dict:
        """삭제됐지만 프로세스가 붙잡아 공간이 회수되지 않는 파일을 조회한다."""
        result = call_agent(_k8s(cluster, account), node, "deleted")
        return result

    server.register_tool(Tool(
        name="open_deleted_files",
        description=(
            "삭제됐지만 프로세스가 파일 핸들을 붙잡고 있어 디스크 공간이 회수되지 않는 파일을 찾습니다. "
            "'df 는 꽉 찼는데 du 로는 용량이 안 잡히는' 전형적 미스터리의 원인입니다. "
            "해당 프로세스를 재시작하면 공간이 회수된다는 신호가 됩니다 (reclaimable_bytes_total)."
        ),
        parameters=[CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM],
        handler=open_deleted_files,
    ))

    # ── Tool 6: 프로세스 자원 사용 (NodeHighCpu / NodeHighMemory) ──
    def process_usage(cluster: str, node: str, by: str = "cpu", top: int = 15, account: str = None) -> dict:
        """CPU 또는 메모리 상위 프로세스를 조회한다."""
        return call_agent(_k8s(cluster, account), node, "proctop",
                          {"by": by or "cpu", "top": int(top)})

    server.register_tool(Tool(
        name="process_usage",
        description=(
            "노드에서 CPU 또는 메모리를 가장 많이 쓰는 '프로세스'를 조회합니다. "
            "NodeHighCpu / NodeHighMemory 알람에서 Prometheus 는 노드 총사용률만 알려줄 뿐 "
            "'어느 프로세스가 원인인지'는 알 수 없습니다(cAdvisor 도 컨테이너 단위까지만). "
            "by='cpu' 면 %CPU, by='mem' 이면 RSS 기준 상위 프로세스를 반환합니다."
        ),
        parameters=[
            CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM,
            ToolParameter(name="by", type="string", description="정렬 기준 (기본 cpu)", required=False,
                         enum=["cpu", "mem"]),
            ToolParameter(name="top", type="integer", description="상위 N개 (기본 15, 최대 50)", required=False),
        ],
        handler=process_usage,
    ))

    # ── Tool 7: 커널 링버퍼 (PodOOMKilled / NodeNotReady / PodCrashLooping) ──
    def kernel_messages(cluster: str, node: str, filter: str = "", lines: int = 100, account: str = None) -> dict:
        """커널 링버퍼(dmesg)에서 oom-killer/segfault/I-O·FS 오류 등을 조회한다."""
        params = {"lines": int(lines)}
        if filter:
            params["filter"] = filter
        return call_agent(_k8s(cluster, account), node, "kmsg", params)

    server.register_tool(Tool(
        name="kernel_messages",
        description=(
            "노드 커널 링버퍼(dmesg)를 조회합니다. 기본 필터는 장애 직결 이벤트(oom/segfault/hung task/"
            "I-O·파일시스템 오류/link down/panic)입니다. "
            "PodOOMKilled 에서 k8s 는 'OOMKilled 됐다'는 사실만 알려주지만, 커널 oom-killer 로그는 "
            "'왜 그 프로세스가 victim 이 됐는지, cgroup 한도 OOM 인지 노드 전체 OOM 인지'를 보여줍니다. "
            "NodeNotReady/CrashLooping 의 커널 레벨 원인(segfault, I/O 멈춤)도 여기서만 보입니다."
        ),
        parameters=[
            CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM,
            ToolParameter(name="filter", type="string", description="추가 정규식 필터 (생략 시 기본 장애 필터)", required=False),
            ToolParameter(name="lines", type="integer", description="최신 N줄 (기본 100, 최대 400)", required=False),
        ],
        handler=kernel_messages,
    ))

    # ── Tool 8: 노드 OS 상태 (NodeNotReady / NodeDown) ──
    def node_os_status(cluster: str, node: str, account: str = None) -> dict:
        """load·uptime·메모리 요약 + 프로세스 상태(D/Z)·PID 고갈을 조회한다."""
        return call_agent(_k8s(cluster, account), node, "nodestat")

    server.register_tool(Tool(
        name="node_os_status",
        description=(
            "노드의 OS 레벨 상태를 조회합니다: load average, uptime, 메모리 요약, "
            "프로세스 상태 집계와 **D(uninterruptible, I/O 멈춤)·Z(zombie) 프로세스 목록**, PID 고갈 여부. "
            "NodeNotReady/NodeDown 에서 k8s 는 '상태'만 알려주지만, kubelet 이 왜 죽었는지의 단서 "
            "(D-state 누적=스토리지 행, PID 고갈, 과부하)는 노드에서만 보입니다. "
            "(k8s MCP 의 get_node_status 는 kubectl 관점의 노드 정보로, 이 OS 레벨 상태와 다릅니다.)"
        ),
        parameters=[CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM],
        handler=node_os_status,
    ))

    # ── Tool 9: 노드 네트워크/런타임 설정 (PodImagePullError) ──
    def node_network_config(cluster: str, node: str, account: str = None) -> dict:
        """노드의 DNS/hosts/컨테이너 런타임 레지스트리 설정 파일을 조회한다."""
        return call_agent(_k8s(cluster, account), node, "netcfg")

    server.register_tool(Tool(
        name="node_network_config",
        description=(
            "노드의 DNS(resolv.conf)/hosts/컨테이너 런타임 레지스트리 설정(containerd·docker·k3s)을 조회합니다. "
            "PodImagePullError 에서 k8s 이벤트는 실패 메시지를 주지만, '노드가 실제로 어떤 DNS·레지스트리 "
            "미러·insecure-registry·CA 설정을 쓰는지'는 노드의 설정 파일에만 있습니다. "
            "이미지 pull 실패(잘못된 미러, DNS 오설정, 누락된 CA)의 근본 원인 확인용입니다."
        ),
        parameters=[CLUSTER_PARAM, ACCOUNT_PARAM, NODE_PARAM],
        handler=node_network_config,
    ))

    return server


if __name__ == "__main__":
    serve_from_cli(create_server(), DEFAULT_PORT)
