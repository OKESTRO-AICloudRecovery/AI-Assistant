-- 알람이 resolved 로 닫힐 때, 그 원인이 "사용자가 적용한 해결책 덕분"인지 "Alertmanager 가 알아서 해소"인지 구분한다.
-- 분류 규칙: resolved 직전 status 가 done 이면 manual, 그 외(unseen / regenerating / in_progress)면 auto.
-- nullable — 아직 resolved 되지 않은 row 와 마이그레이션 이전의 과거 row 는 NULL.
ALTER TABLE "alerts" ADD COLUMN "resolution_type" TEXT;
