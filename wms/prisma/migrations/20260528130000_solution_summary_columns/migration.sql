-- n8n LLM 이 만든 요약 페이로드(JSON) + 해결책 적용 방식 컬럼 추가
ALTER TABLE "alerts"     ADD COLUMN "alert_summary"    TEXT;
ALTER TABLE "alert_logs" ADD COLUMN "solution_summary" TEXT;
ALTER TABLE "alert_logs" ADD COLUMN "solution_type"    TEXT;
