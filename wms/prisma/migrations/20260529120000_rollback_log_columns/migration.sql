-- 한 해결책(plan log)당 롤백 실행 기록 1건 보관.
-- rollback_applied_at 이 set 되어 있으면 이미 SRM 으로 롤백을 보낸 상태로 간주 — 같은 log 에 대해 한 번만 허용한다.
ALTER TABLE "alert_logs" ADD COLUMN "rollback_applied_at" TIMESTAMPTZ(6);
ALTER TABLE "alert_logs" ADD COLUMN "rollback_by" VARCHAR(50);
ALTER TABLE "alert_logs" ADD COLUMN "rollback_result" TEXT;
