-- Alertmanager fingerprint 컬럼 추가 — firing/resolved 매칭 키.
-- 채워진 값은 유일해야 하지만 nullable 이라 구 데이터엔 NULL 다수 허용 (Postgres 의 unique 는 NULL 중복 허용).
ALTER TABLE "alerts" ADD COLUMN "fingerprint" TEXT;
CREATE UNIQUE INDEX "alerts_fingerprint_key" ON "alerts"("fingerprint");
