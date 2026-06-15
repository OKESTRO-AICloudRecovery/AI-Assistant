"""
MCP Server Base Framework
=========================
Model Context Protocol (MCP) 서버의 핵심 프레임워크.
JSON-RPC 2.0 메시지를 두 가지 transport로 처리한다.

  1. stdio        : stdin/stdout 파이프 (n8n과 동일 호스트일 때)
  2. HTTP/JSON-RPC: POST 한 번에 JSON-RPC 요청/응답 (n8n과 다른 호스트일 때)

이 프로젝트에서는 n8n과 MCP 서버가 서로 다른 호스트에 있으므로
HTTP transport(run_http)를 기본으로 사용한다.

참고 스펙: https://modelcontextprotocol.io/specification/2025-11-25
"""

import json
import sys
import logging
from typing import Any, Callable, Optional
from dataclasses import dataclass, field, asdict

logger = logging.getLogger(__name__)

# ──────────────────────────────────────────────
# Data classes for MCP protocol primitives
# ──────────────────────────────────────────────

@dataclass
class ToolParameter:
    """MCP Tool의 개별 파라미터 정의"""
    name: str
    type: str  # "string", "number", "boolean", "integer"
    description: str
    required: bool = True
    enum: Optional[list] = None


@dataclass
class Tool:
    """
    MCP Tool 정의.
    AI Agent가 호출할 수 있는 함수 단위 인터페이스.
    """
    name: str
    description: str
    parameters: list  # list of ToolParameter
    handler: Callable = None  # 실제 실행 함수

    def input_schema(self) -> dict:
        """JSON Schema 형식으로 파라미터 스키마 반환"""
        properties = {}
        required = []
        for p in self.parameters:
            prop = {"type": p.type, "description": p.description}
            if p.enum:
                prop["enum"] = p.enum
            properties[p.name] = prop
            if p.required:
                required.append(p.name)
        return {
            "type": "object",
            "properties": properties,
            "required": required,
        }


@dataclass
class Resource:
    """
    MCP Resource 정의.
    Application-controlled 데이터 소스 (읽기 전용).
    """
    uri: str
    name: str
    description: str
    mime_type: str = "application/json"
    handler: Callable = None


# ──────────────────────────────────────────────
# MCP Server
# ──────────────────────────────────────────────

class MCPServer:
    """
    MCP 프로토콜 서버 구현체.

    - JSON-RPC 2.0 (stdio / HTTP) 통신
    - Tool / Resource 등록 및 라우팅
    - initialize / tools/list / tools/call / resources/list / resources/read 처리

    사용 예 (HTTP):
        server = MCPServer("prometheus-incident-mcp", "1.0.0")
        server.register_tool(tool)
        server.run_http(host="0.0.0.0", port=8081)
    """

    PROTOCOL_VERSION = "2024-11-05"

    def __init__(self, name: str, version: str, description: str = ""):
        self.name = name
        self.version = version
        self.description = description
        self.tools: dict[str, Tool] = {}
        self.resources: dict[str, Resource] = {}
        self._initialized = False

    # ── Tool / Resource 등록 ──

    def register_tool(self, tool: Tool):
        """Tool 등록"""
        self.tools[tool.name] = tool
        logger.info(f"Tool registered: {tool.name}")

    def register_resource(self, resource: Resource):
        """Resource 등록"""
        self.resources[resource.uri] = resource
        logger.info(f"Resource registered: {resource.uri}")

    # ── JSON-RPC 메시지 처리 ──

    def _handle_initialize(self, params: dict) -> dict:
        """MCP initialize 핸드셰이크 응답"""
        self._initialized = True
        return {
            "protocolVersion": self.PROTOCOL_VERSION,
            "capabilities": {
                "tools": {"listChanged": False},
                "resources": {"subscribe": False, "listChanged": False},
            },
            "serverInfo": {
                "name": self.name,
                "version": self.version,
            },
        }

    def _handle_tools_list(self, params: dict) -> dict:
        """등록된 Tool 목록 반환"""
        tools_list = []
        for tool in self.tools.values():
            tools_list.append({
                "name": tool.name,
                "description": tool.description,
                "inputSchema": tool.input_schema(),
            })
        return {"tools": tools_list}

    def _handle_tools_call(self, params: dict) -> dict:
        """Tool 실행 및 결과 반환"""
        tool_name = params.get("name")
        arguments = params.get("arguments", {})

        if tool_name not in self.tools:
            return {
                "content": [{"type": "text", "text": f"Error: Unknown tool '{tool_name}'"}],
                "isError": True,
            }

        tool = self.tools[tool_name]
        try:
            result = tool.handler(**arguments)
            # handler가 dict를 반환하면 JSON 직렬화
            if isinstance(result, dict) or isinstance(result, list):
                text = json.dumps(result, ensure_ascii=False, indent=2, default=str)
            else:
                text = str(result)
            return {
                "content": [{"type": "text", "text": text}],
                "isError": False,
            }
        except Exception as e:
            logger.error(f"Tool execution error: {tool_name} - {e}")
            return {
                "content": [{"type": "text", "text": f"Error executing '{tool_name}': {str(e)}"}],
                "isError": True,
            }

    def _handle_resources_list(self, params: dict) -> dict:
        """등록된 Resource 목록 반환"""
        resources_list = []
        for res in self.resources.values():
            resources_list.append({
                "uri": res.uri,
                "name": res.name,
                "description": res.description,
                "mimeType": res.mime_type,
            })
        return {"resources": resources_list}

    def _handle_resources_read(self, params: dict) -> dict:
        """Resource 읽기"""
        uri = params.get("uri")
        if uri not in self.resources:
            return {
                "contents": [{
                    "uri": uri,
                    "mimeType": "text/plain",
                    "text": f"Error: Unknown resource '{uri}'",
                }]
            }

        resource = self.resources[uri]
        try:
            result = resource.handler()
            if isinstance(result, dict) or isinstance(result, list):
                text = json.dumps(result, ensure_ascii=False, indent=2, default=str)
            else:
                text = str(result)
            return {
                "contents": [{
                    "uri": uri,
                    "mimeType": resource.mime_type,
                    "text": text,
                }]
            }
        except Exception as e:
            return {
                "contents": [{
                    "uri": uri,
                    "mimeType": "text/plain",
                    "text": f"Error reading resource: {str(e)}",
                }]
            }

    # ── 메시지 라우팅 ──

    def _route(self, method: str, params: dict) -> Optional[dict]:
        """JSON-RPC method를 핸들러에 라우팅"""
        routes = {
            "initialize": self._handle_initialize,
            "tools/list": self._handle_tools_list,
            "tools/call": self._handle_tools_call,
            "resources/list": self._handle_resources_list,
            "resources/read": self._handle_resources_read,
        }
        handler = routes.get(method)
        if handler:
            return handler(params)
        return None

    # ── Notification 처리 (응답 불필요) ──

    _NOTIFICATIONS = {"notifications/initialized", "notifications/cancelled"}

    # ── stdio 메인루프 ──

    def run(self):
        """
        stdin에서 JSON-RPC 메시지를 읽고, stdout으로 응답.
        MCP 표준 stdio transport 구현.
        """
        logger.info(f"Starting MCP server (stdio): {self.name} v{self.version}")

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue

            try:
                request = json.loads(line)
            except json.JSONDecodeError as e:
                self._send_error(None, -32700, f"Parse error: {e}")
                continue

            method = request.get("method")
            params = request.get("params", {})
            req_id = request.get("id")

            # Notification (id 없음) → 응답하지 않음
            if req_id is None or method in self._NOTIFICATIONS:
                logger.debug(f"Notification received: {method}")
                continue

            result = self._route(method, params)
            if result is not None:
                self._send_result(req_id, result)
            else:
                self._send_error(req_id, -32601, f"Method not found: {method}")

    def _send_result(self, req_id: Any, result: dict):
        """JSON-RPC success 응답 전송 (stdio)"""
        response = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": result,
        }
        sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    def _send_error(self, req_id: Any, code: int, message: str):
        """JSON-RPC error 응답 전송 (stdio)"""
        response = {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": code, "message": message},
        }
        sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    # ── HTTP transport ──

    def _process_message(self, request: Any) -> Optional[dict]:
        """
        단일 JSON-RPC 메시지를 처리하여 응답 dict를 반환한다.
        Notification(id 없음) 또는 빈 메시지는 None을 반환(응답 불필요).
        HTTP/배치 처리에서 공통으로 사용한다.
        """
        if not isinstance(request, dict):
            return {"jsonrpc": "2.0", "id": None,
                    "error": {"code": -32600, "message": "Invalid Request"}}

        method = request.get("method")
        params = request.get("params", {}) or {}
        req_id = request.get("id")

        # Notification (id 없음) → 응답하지 않음
        if req_id is None or method in self._NOTIFICATIONS:
            logger.debug(f"Notification received over HTTP: {method}")
            return None

        result = self._route(method, params)
        if result is not None:
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        return {"jsonrpc": "2.0", "id": req_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"}}

    def run_http(self, host: str = "0.0.0.0", port: int = 8080):
        """
        HTTP/JSON-RPC transport.
        POST 본문에 단일 또는 배열(batch) JSON-RPC 메시지를 받아 처리한다.
        stdio와 달리 initialize 핸드셰이크 없이도 tools/list, tools/call을 바로 호출할 수 있다.

        엔드포인트:
          POST /            (또는 임의 경로)  → JSON-RPC 처리
          GET  /health                       → 상태 확인
        """
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        srv = self  # 핸들러 클로저에서 참조

        class _Handler(BaseHTTPRequestHandler):
            def _write_json(self, obj, status=200):
                body = json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.path.rstrip("/") in ("", "/health"):
                    self._write_json({
                        "status": "ok",
                        "server": srv.name,
                        "version": srv.version,
                        "tools": list(srv.tools.keys()),
                    })
                else:
                    self._write_json({"error": "Not found"}, status=404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0) or 0)
                raw = self.rfile.read(length) if length else b""
                try:
                    request = json.loads(raw.decode("utf-8")) if raw else {}
                except json.JSONDecodeError as e:
                    self._write_json(
                        {"jsonrpc": "2.0", "id": None,
                         "error": {"code": -32700, "message": f"Parse error: {e}"}},
                        status=400,
                    )
                    return

                # 배치 요청
                if isinstance(request, list):
                    responses = [r for r in (srv._process_message(m) for m in request)
                                 if r is not None]
                    self._write_json(responses)
                    return

                response = srv._process_message(request)
                if response is None:
                    # notification → 본문 없는 204
                    self.send_response(204)
                    self.end_headers()
                    return
                self._write_json(response)

            def log_message(self, fmt, *args):  # 액세스 로그를 stderr로
                logger.debug("HTTP %s - %s", self.address_string(), fmt % args)

        httpd = ThreadingHTTPServer((host, port), _Handler)
        logger.info(f"Starting MCP server (HTTP): {self.name} v{self.version} "
                    f"on http://{host}:{port}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            logger.info("Shutting down MCP HTTP server")
            httpd.shutdown()


# ──────────────────────────────────────────────
# CLI 실행 헬퍼
# ──────────────────────────────────────────────

def serve_from_cli(server: "MCPServer", default_port: int):
    """
    각 서버의 __main__에서 공통으로 사용하는 실행 헬퍼.

    transport 선택 우선순위:
      1. CLI 인자 "--stdio"        → stdio
      2. CLI 인자 "--http"         → HTTP
      3. 환경변수 MCP_TRANSPORT    → "stdio" | "http"
      4. 기본값                    → HTTP (n8n과 다른 호스트 가정)

    포트 선택:  --port N  >  환경변수 MCP_HTTP_PORT  >  default_port
    호스트:     환경변수 MCP_HTTP_HOST (기본 0.0.0.0)
    """
    import os

    argv = sys.argv[1:]
    transport = os.environ.get("MCP_TRANSPORT", "").lower()

    if "--stdio" in argv:
        transport = "stdio"
    elif "--http" in argv:
        transport = "http"
    elif not transport:
        transport = "http"  # 기본: HTTP

    if transport == "stdio":
        server.run()
        return

    # HTTP
    port = int(os.environ.get("MCP_HTTP_PORT", str(default_port)))
    if "--port" in argv:
        try:
            port = int(argv[argv.index("--port") + 1])
        except (IndexError, ValueError):
            pass
    host = os.environ.get("MCP_HTTP_HOST", "0.0.0.0")
    server.run_http(host, port)
