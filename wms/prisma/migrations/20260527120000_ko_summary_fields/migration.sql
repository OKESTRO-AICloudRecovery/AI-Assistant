-- 한글 요약 / 카테고리 필드 추가
ALTER TABLE "alerts" ADD COLUMN "ko_summary" TEXT;
ALTER TABLE "alerts" ADD COLUMN "category" TEXT;

ALTER TABLE "alert_logs" ADD COLUMN "ko_plan_summary" TEXT;
ALTER TABLE "alert_logs" ADD COLUMN "ko_result_summary" TEXT;

-- 통계 집계에 자주 쓰는 인덱스
CREATE INDEX "alerts_status_idx" ON "alerts"("status");
CREATE INDEX "alerts_created_at_idx" ON "alerts"("created_at");

-- 기존 데이터 backfill — name 의 알려진 토큰으로 category 추정
UPDATE "alerts" SET "category" = 'Disk'    WHERE "name" ILIKE '%disk%'    AND "category" IS NULL;
UPDATE "alerts" SET "category" = 'CPU'     WHERE "name" ILIKE '%cpu%'     AND "category" IS NULL;
UPDATE "alerts" SET "category" = 'Memory'  WHERE ("name" ILIKE '%memory%' OR "name" ILIKE '%mem%') AND "category" IS NULL;
UPDATE "alerts" SET "category" = 'Network' WHERE ("name" ILIKE '%network%' OR "name" ILIKE '%net%') AND "category" IS NULL;
UPDATE "alerts" SET "category" = 'Pod'     WHERE ("name" ILIKE '%pod%' OR "name" ILIKE '%crashloop%') AND "category" IS NULL;
UPDATE "alerts" SET "category" = 'Other'   WHERE "category" IS NULL;
