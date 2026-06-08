-- 한 해결책(plan log)당 최신 검증 결과 1건 저장
ALTER TABLE "alert_logs" ADD COLUMN "verify_result" TEXT;
ALTER TABLE "alert_logs" ADD COLUMN "verified_at" TIMESTAMPTZ(6);
