#!/usr/bin/env python3
"""
Loki MCP Server for Incident Response
======================================
클라우드 장애 대응 전주기 자동화를 위한 Grafana Loki MCP 서버.

장애 로그 분석에 특화된 Tool:
  - query_logs           : LogQL 쿼리로 로그 조회
  - search_error_logs    : 에러/경고 로그 자동 검색
  - get_log_labels       : 사용 가능한 로그 레이블 조회
  - get_log_context      : 특정 시점 전후 로그 컨텍스트 조회

멀티테넌트: 고객사별 Loki 주소는 tool 의 cluster 인자로 WMS DB 에서 조회한다.
사용법 (HTTP, n8n과 다른 호스트 권장):
    export DATABASE_URL=postgresql://...    # WMS 와 동일
    export CLUSTER_SECRET_KEY=...           # WMS 와 동일 (없으면 AUTH_SECRET)
    python loki_mcp/server.py --http --port 8082
    # 각 tool 호출 시 arguments 에 cluster=<고객사명> 을 넣는다.
"""

import os
import sys
import json
import logging
from datetime import datetime, timedelta
from urllib.request import urlopen, Request
from urllib.error import URLError, HTTPError
from urllib.parse import urlencode, quote

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from common.mcp_server import MCPServer, Tool, ToolParameter, serve_from_cli
from common.cluster_conn import load_cluster_conn, require_backend

logging.basicConfig(level=logging.INFO, stream=sys.stderr)
logger = logging.getLogger(__name__)

# 이 서버의 기본 HTTP 포트
DEFAULT_PORT = 8082


class LokiClient:
    """Grafana Loki HTTP API 클라이언트"""

    def __init__(self, base_url: str, username: str = None, password: str = None,
                 org_id: str = None):
        self.base_url = base_url.rstrip("/")
        self.username = username
        self.password = password
        self.org_id = org_id

    def _request(self, path: str, params: dict = None) -> dict:
        url = f"{self.base_url}{path}"
        if params:
            url += "?" + urlencode(params, quote_via=quote)

        req = Request(url)
        req.add_header("Accept", "application/json")

        if self.username and self.password:
            import base64
            credentials = base64.b64encode(
                f"{self.username}:{self.password}".encode()
            ).decode()
            req.add_header("Authorization", f"Basic {credentials}")

        if self.org_id:
            req.add_header("X-Scope-OrgID", self.org_id)

        try:
            with urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode())
        except HTTPError as e:
            error_body = e.read().decode() if e.fp else str(e)
            raise RuntimeError(f"Loki API error ({e.code}): {error_body}")
        except URLError as e:
            raise RuntimeError(f"Cannot connect to Loki at {self.base_url}: {e.reason}")

    def query_range(self, query: str, start: str, end: str, limit: int = 100,
                    direction: str = "backward") -> dict:
        """LogQL 범위 쿼리"""
        params = {
            "query": query,
            "start": start,
            "end": end,
            "limit": str(limit),
            "direction": direction,
        }
        return self._request("/loki/api/v1/query_range", params)

    def get_labels(self) -> dict:
        """사용 가능한 레이블 이름 조회"""
        return self._request("/loki/api/v1/labels")

    def get_label_values(self, label: str) -> dict:
        """특정 레이블의 값 목록 조회"""
        return self._request(f"/loki/api/v1/label/{label}/values")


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
    """장애 대응 특화 Loki MCP 서버 생성 (멀티테넌트)"""

    server = MCPServer(
        name="loki-incident-mcp",
        version="2.0.0",
        description="클라우드 장애 대응을 위한 Loki 로그 분석 MCP 서버 (고객사별 backend)",
    )

    def _client(cluster: str, account: str = None) -> LokiClient:
        """cluster(+account) 인자로 해당 고객사의 Loki 클라이언트를 만든다."""
        l = require_backend(load_cluster_conn(cluster, account), "loki")
        return LokiClient(l["url"], l.get("username"), l.get("password"), l.get("orgId"))

    # ── 공통 유틸리티 ──

    def _parse_log_results(result: dict) -> list:
        """Loki 쿼리 결과를 파싱하여 읽기 쉬운 형태로 변환"""
        streams = result.get("data", {}).get("result", [])
        entries = []
        for stream in streams:
            labels = stream.get("stream", {})
            for ts, line in stream.get("values", []):
                entries.append({
                    "timestamp": ts,
                    "datetime": datetime.fromtimestamp(
                        int(ts) / 1_000_000_000
                    ).isoformat(),
                    "labels": labels,
                    "message": line,
                })
        return entries

    def _time_range(minutes: int) -> tuple:
        """현재로부터 N분 전까지의 시간 범위를 나노초 타임스탬프로 반환"""
        end = datetime.utcnow()
        start = end - timedelta(minutes=minutes)
        return (
            str(int(start.timestamp() * 1_000_000_000)),
            str(int(end.timestamp() * 1_000_000_000)),
        )

    # ── Tool 1: LogQL 로그 쿼리 ──
    def query_logs(cluster: str, query: str, duration_minutes: int = 30, limit: int = 100, account: str = None) -> dict:
        """LogQL 쿼리로 로그를 조회한다."""
        client = _client(cluster, account)
        start, end = _time_range(duration_minutes)
        result = client.query_range(query, start, end, limit)
        entries = _parse_log_results(result)
        return {
            "query": query,
            "time_range_minutes": duration_minutes,
            "total_entries": len(entries),
            "entries": entries,
        }

    server.register_tool(Tool(
        name="query_logs",
        description=(
            "LogQL 쿼리를 사용하여 Loki에서 로그를 조회합니다. "
            "예: '{job=\"node-exporter\"}' 로 특정 job의 로그 조회, "
            "'{namespace=\"alert-service\"} |= \"error\"' 로 에러 로그 필터링. "
            "장애 발생 시 관련 로그를 수집하는 데 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="query", type="string", description="LogQL 쿼리 문자열"),
            ToolParameter(name="duration_minutes", type="integer", description="조회 기간 (분, 기본 30)", required=False),
            ToolParameter(name="limit", type="integer", description="최대 반환 로그 수 (기본 100)", required=False),
        ],
        handler=query_logs,
    ))

    # ── Tool 2: 에러/경고 로그 자동 검색 ──
    def search_error_logs(
        cluster: str,
        job: str = "",
        namespace: str = "",
        severity: str = "error",
        duration_minutes: int = 30,
        limit: int = 50,
        account: str = None,
    ) -> dict:
        """
        에러 또는 경고 수준의 로그를 자동으로 검색한다.
        장애 발생 시 빠르게 에러 로그를 찾아내는 편의 Tool.
        """
        client = _client(cluster, account)
        # LogQL 구성
        selectors = []
        if job:
            selectors.append(f'job="{job}"')
        if namespace:
            selectors.append(f'namespace="{namespace}"')

        label_selector = "{" + ",".join(selectors) + "}" if selectors else '{}'

        # 심각도별 필터 패턴
        patterns = {
            "error": '|~ "(?i)(error|err|fatal|panic|exception|traceback)"',
            "warning": '|~ "(?i)(warn|warning)"',
            "critical": '|~ "(?i)(critical|fatal|panic|oom|kill)"',
        }
        filter_expr = patterns.get(severity, patterns["error"])
        query = f"{label_selector} {filter_expr}"

        start, end = _time_range(duration_minutes)
        result = client.query_range(query, start, end, limit)
        entries = _parse_log_results(result)

        return {
            "search_severity": severity,
            "generated_query": query,
            "time_range_minutes": duration_minutes,
            "total_entries": len(entries),
            "entries": entries,
        }

    server.register_tool(Tool(
        name="search_error_logs",
        description=(
            "에러/경고/크리티컬 수준의 로그를 자동으로 검색합니다. "
            "LogQL을 모르더라도 job명이나 namespace만 지정하면 "
            "해당 서비스의 에러 로그를 빠르게 찾아냅니다. "
            "장애 원인 분석의 핵심 도구입니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="job", type="string", description="Prometheus job 이름", required=False),
            ToolParameter(name="namespace", type="string", description="Kubernetes namespace", required=False),
            ToolParameter(name="severity", type="string", description="심각도 필터", required=False,
                         enum=["error", "warning", "critical"]),
            ToolParameter(name="duration_minutes", type="integer", description="조회 기간 (분)", required=False),
            ToolParameter(name="limit", type="integer", description="최대 로그 수", required=False),
        ],
        handler=search_error_logs,
    ))

    # ── Tool 3: 로그 레이블 조회 ──
    def get_log_labels(cluster: str, label_name: str = "", account: str = None) -> dict:
        """사용 가능한 로그 레이블 또는 특정 레이블의 값을 조회한다."""
        client = _client(cluster, account)
        if label_name:
            result = client.get_label_values(label_name)
            values = result.get("data", [])
            return {"label": label_name, "values": values, "count": len(values)}
        else:
            result = client.get_labels()
            labels = result.get("data", [])
            return {"labels": labels, "count": len(labels)}

    server.register_tool(Tool(
        name="get_log_labels",
        description=(
            "Loki에서 사용 가능한 로그 레이블 목록을 조회하거나, "
            "특정 레이블의 값 목록을 조회합니다. "
            "LogQL 쿼리를 구성하기 전에 어떤 레이블이 존재하는지 탐색할 때 사용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(
                name="label_name",
                type="string",
                description="조회할 레이블 이름 (빈 문자열이면 전체 레이블 목록 반환)",
                required=False,
            ),
        ],
        handler=get_log_labels,
    ))

    # ── Tool 4: 특정 시점 전후 로그 컨텍스트 조회 ──
    def get_log_context(
        cluster: str,
        query: str,
        target_time: str,
        context_minutes: int = 5,
        limit: int = 50,
        account: str = None,
    ) -> dict:
        """
        특정 시점(target_time) 전후의 로그를 조회한다.
        장애 발생 시각 전후 컨텍스트 확인용.
        """
        client = _client(cluster, account)
        try:
            target_dt = datetime.fromisoformat(target_time.replace("Z", "+00:00"))
        except ValueError:
            target_dt = datetime.utcnow()

        before = target_dt - timedelta(minutes=context_minutes)
        after = target_dt + timedelta(minutes=context_minutes)

        start_ns = str(int(before.timestamp() * 1_000_000_000))
        end_ns = str(int(after.timestamp() * 1_000_000_000))

        result = client.query_range(query, start_ns, end_ns, limit, direction="forward")
        entries = _parse_log_results(result)

        return {
            "target_time": target_time,
            "context_window_minutes": context_minutes,
            "context_range": {
                "from": before.isoformat() + "Z",
                "to": after.isoformat() + "Z",
            },
            "total_entries": len(entries),
            "entries": entries,
        }

    server.register_tool(Tool(
        name="get_log_context",
        description=(
            "특정 시점 전후의 로그를 조회합니다. "
            "장애 발생 시각(alertmanager의 startsAt 등)을 기준으로 "
            "전후 N분간의 로그 컨텍스트를 확인하여 원인 분석에 활용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="query", type="string", description="LogQL 쿼리 문자열"),
            ToolParameter(name="target_time", type="string", description="기준 시점 (ISO 8601 형식)"),
            ToolParameter(name="context_minutes", type="integer", description="전후 조회 범위 (분, 기본 5)", required=False),
            ToolParameter(name="limit", type="integer", description="최대 로그 수 (기본 50)", required=False),
        ],
        handler=get_log_context,
    ))

    return server


if __name__ == "__main__":
    serve_from_cli(create_server(), DEFAULT_PORT)
