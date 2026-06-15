#!/usr/bin/env python3
"""
Prometheus MCP Server for Incident Response
============================================
클라우드 장애 대응 전주기 자동화를 위한 Prometheus MCP 서버.

범용 Prometheus MCP 서버와 달리, 장애 감지/분석에 특화된 Tool을 제공:
  - get_firing_alerts     : 현재 firing 중인 알람 조회
  - query_metric          : PromQL 즉시 쿼리 실행
  - query_metric_range    : PromQL 범위 쿼리 실행
  - get_alert_rules       : 알람 규칙 조회
  - get_target_health     : 스크래핑 대상 상태 확인

멀티테넌트: 고객사별 Prometheus 주소는 tool 의 cluster 인자로 WMS DB 에서 조회한다.
사용법 (HTTP, n8n과 다른 호스트 권장):
    export DATABASE_URL=postgresql://...    # WMS 와 동일
    export CLUSTER_SECRET_KEY=...           # WMS 와 동일 (없으면 AUTH_SECRET)
    python prometheus_mcp/server.py --http --port 8081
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

# 상위 디렉토리의 common 모듈 import
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from common.mcp_server import MCPServer, Tool, ToolParameter, serve_from_cli
from common.cluster_conn import load_cluster_conn, require_backend

logging.basicConfig(level=logging.INFO, stream=sys.stderr)
logger = logging.getLogger(__name__)

# 이 서버의 기본 HTTP 포트
DEFAULT_PORT = 8081


class PrometheusClient:
    """Prometheus HTTP API 클라이언트"""

    def __init__(self, base_url: str, username: str = None, password: str = None):
        self.base_url = base_url.rstrip("/")
        self.username = username
        self.password = password

    def _request(self, path: str, params: dict = None) -> dict:
        """Prometheus API에 GET 요청"""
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

        try:
            with urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode())
        except HTTPError as e:
            error_body = e.read().decode() if e.fp else str(e)
            raise RuntimeError(f"Prometheus API error ({e.code}): {error_body}")
        except URLError as e:
            raise RuntimeError(f"Cannot connect to Prometheus at {self.base_url}: {e.reason}")

    def instant_query(self, query: str, time: str = None) -> dict:
        """PromQL 즉시 쿼리"""
        params = {"query": query}
        if time:
            params["time"] = time
        return self._request("/api/v1/query", params)

    def range_query(self, query: str, start: str, end: str, step: str = "60s") -> dict:
        """PromQL 범위 쿼리"""
        params = {"query": query, "start": start, "end": end, "step": step}
        return self._request("/api/v1/query_range", params)

    def get_alerts(self) -> dict:
        """현재 알람 상태 조회"""
        return self._request("/api/v1/alerts")

    def get_rules(self) -> dict:
        """알람 규칙 조회"""
        return self._request("/api/v1/rules")

    def get_targets(self) -> dict:
        """스크래핑 대상 상태 조회"""
        return self._request("/api/v1/targets")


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
    """장애 대응 특화 Prometheus MCP 서버 생성 (멀티테넌트)"""

    server = MCPServer(
        name="prometheus-incident-mcp",
        version="2.0.0",
        description="클라우드 장애 대응을 위한 Prometheus MCP 서버 (고객사별 backend)",
    )

    def _client(cluster: str, account: str = None) -> PrometheusClient:
        """cluster(+account) 인자로 해당 고객사의 Prometheus 클라이언트를 만든다."""
        p = require_backend(load_cluster_conn(cluster, account), "prometheus")
        return PrometheusClient(p["url"], p.get("username"), p.get("password"))

    # ── Tool 1: 현재 firing 중인 알람 조회 ──
    def get_firing_alerts(cluster: str, state: str = "firing", account: str = None) -> dict:
        """현재 활성화된 알람을 조회한다. 장애 감지의 시작점."""
        client = _client(cluster, account)
        result = client.get_alerts()
        alerts = result.get("data", {}).get("alerts", [])
        if state != "all":
            alerts = [a for a in alerts if a.get("state") == state]

        return {
            "total_count": len(alerts),
            "alerts": [
                {
                    "alertname": a.get("labels", {}).get("alertname", "unknown"),
                    "state": a.get("state"),
                    "severity": a.get("labels", {}).get("severity", "unknown"),
                    "instance": a.get("labels", {}).get("instance", ""),
                    "summary": a.get("annotations", {}).get("summary", ""),
                    "description": a.get("annotations", {}).get("description", ""),
                    "active_since": a.get("activeAt", ""),
                    "labels": a.get("labels", {}),
                }
                for a in alerts
            ],
        }

    server.register_tool(Tool(
        name="get_firing_alerts",
        description=(
            "현재 Prometheus에서 firing 중인 알람 목록을 조회합니다. "
            "장애 감지 후 어떤 알람이 활성화되어 있는지 파악하는 첫 단계입니다. "
            "state='firing'이면 활성 알람만, 'all'이면 전체를 반환합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(
                name="state",
                type="string",
                description="알람 상태 필터 (firing / pending / all)",
                required=False,
                enum=["firing", "pending", "all"],
            ),
        ],
        handler=get_firing_alerts,
    ))

    # ── Tool 2: PromQL 즉시 쿼리 ──
    def query_metric(cluster: str, query: str, time: str = None, account: str = None) -> dict:
        """PromQL 쿼리를 실행하여 현재 메트릭 값을 조회한다."""
        client = _client(cluster, account)
        result = client.instant_query(query, time)
        data = result.get("data", {})
        return {
            "result_type": data.get("resultType"),
            "results": data.get("result", []),
        }

    server.register_tool(Tool(
        name="query_metric",
        description=(
            "PromQL 쿼리를 실행하여 현재 시점의 메트릭 값을 조회합니다. "
            "예: 'node_filesystem_avail_bytes{mountpoint=\"/\"}' 로 디스크 잔여 공간 확인, "
            "'100 - (node_filesystem_avail_bytes / node_filesystem_size_bytes * 100)' "
            "로 디스크 사용률(%) 계산. 장애 원인 분석과 조치 후 검증에 활용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="query", type="string", description="PromQL 쿼리 문자열"),
            ToolParameter(name="time", type="string", description="평가 시점 (RFC3339, 생략 시 현재)", required=False),
        ],
        handler=query_metric,
    ))

    # ── Tool 3: PromQL 범위 쿼리 ──
    def query_metric_range(cluster: str, query: str, duration_minutes: int = 60, step: str = "60s", account: str = None) -> dict:
        """지정 기간의 메트릭 추이를 조회한다. 장애 발생 전후 트렌드 분석용."""
        client = _client(cluster, account)
        end = datetime.utcnow()
        start = end - timedelta(minutes=duration_minutes)
        result = client.range_query(
            query,
            start.isoformat() + "Z",
            end.isoformat() + "Z",
            step,
        )
        data = result.get("data", {})
        return {
            "result_type": data.get("resultType"),
            "time_range": {
                "start": start.isoformat() + "Z",
                "end": end.isoformat() + "Z",
                "step": step,
            },
            "results": data.get("result", []),
        }

    server.register_tool(Tool(
        name="query_metric_range",
        description=(
            "지정 기간 동안의 메트릭 추이를 범위 쿼리로 조회합니다. "
            "장애 발생 전후의 메트릭 변화 트렌드를 분석할 때 사용합니다. "
            "예: 최근 30분간 디스크 사용률 추이, CPU 부하 변화 등."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(name="query", type="string", description="PromQL 쿼리 문자열"),
            ToolParameter(name="duration_minutes", type="integer", description="조회 기간 (분, 기본 60분)", required=False),
            ToolParameter(name="step", type="string", description="데이터 포인트 간격 (기본 60s)", required=False),
        ],
        handler=query_metric_range,
    ))

    # ── Tool 4: 알람 규칙 조회 ──
    def get_alert_rules(cluster: str, type_filter: str = "alerting", account: str = None) -> dict:
        """설정된 알람 규칙을 조회한다. 임계치 확인용."""
        client = _client(cluster, account)
        result = client.get_rules()
        groups = result.get("data", {}).get("groups", [])
        rules = []
        for group in groups:
            for rule in group.get("rules", []):
                if type_filter != "all" and rule.get("type") != type_filter:
                    continue
                rules.append({
                    "group": group.get("name"),
                    "name": rule.get("name"),
                    "query": rule.get("query"),
                    "duration": rule.get("duration"),
                    "state": rule.get("state"),
                    "severity": rule.get("labels", {}).get("severity", ""),
                    "annotations": rule.get("annotations", {}),
                })
        return {"total_rules": len(rules), "rules": rules}

    server.register_tool(Tool(
        name="get_alert_rules",
        description=(
            "Prometheus에 설정된 알람 규칙(alert rules)을 조회합니다. "
            "현재 알람의 임계치(threshold), 평가 주기, 심각도 등을 확인할 수 있습니다. "
            "조치 후 검증 쿼리/임계치를 결정할 때도 유용합니다."
        ),
        parameters=[
            CLUSTER_PARAM,
            ACCOUNT_PARAM,
            ToolParameter(
                name="type_filter",
                type="string",
                description="규칙 유형 필터 (alerting / recording / all)",
                required=False,
                enum=["alerting", "recording", "all"],
            ),
        ],
        handler=get_alert_rules,
    ))

    # ── Tool 5: 타겟 상태 확인 ──
    def get_target_health(cluster: str, account: str = None) -> dict:
        """모니터링 대상(target)들의 상태를 조회한다. 노드/서비스 가용성 확인용."""
        client = _client(cluster, account)
        result = client.get_targets()
        active = result.get("data", {}).get("activeTargets", [])
        return {
            "total_targets": len(active),
            "targets": [
                {
                    "job": t.get("labels", {}).get("job", ""),
                    "instance": t.get("labels", {}).get("instance", ""),
                    "health": t.get("health"),
                    "last_scrape": t.get("lastScrape"),
                    "last_error": t.get("lastError", ""),
                    "scrape_duration_seconds": t.get("lastScrapeDuration"),
                }
                for t in active
            ],
            "summary": {
                "up": sum(1 for t in active if t.get("health") == "up"),
                "down": sum(1 for t in active if t.get("health") == "down"),
                "unknown": sum(1 for t in active if t.get("health") not in ("up", "down")),
            },
        }

    server.register_tool(Tool(
        name="get_target_health",
        description=(
            "Prometheus가 모니터링하는 모든 타겟(노드/서비스)의 상태를 조회합니다. "
            "어떤 노드가 down 상태인지, 스크래핑 에러가 있는지 확인합니다."
        ),
        parameters=[CLUSTER_PARAM, ACCOUNT_PARAM],
        handler=get_target_health,
    ))

    # (멀티테넌트 전환으로 cluster 인자가 필요해진 Resource 는 제거 —
    #  Resource 는 인자를 받지 못하므로 동일 정보는 위 tool 들로 cluster 별 조회한다.)

    return server


if __name__ == "__main__":
    serve_from_cli(create_server(), DEFAULT_PORT)
