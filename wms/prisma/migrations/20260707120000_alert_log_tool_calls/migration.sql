-- ReAct 루프에서 AI 가 호출한 MCP 도구 사용 내역(JSON 문자열) — 관리자 확인용
ALTER TABLE "alert_logs" ADD COLUMN "tool_calls" TEXT;
