-- Alertmanager fingerprint 의 unique 제약을 "active 상태일 때만 유일" 로 약화한다.
--
-- 배경:
--   - Alertmanager fingerprint 는 라벨 셋의 해시이므로 같은 장애 알람이 재발하면 값이 동일하게 들어온다.
--   - 기존 컬럼 단위 unique 제약은 "같은 fingerprint 의 두 번째 firing" 을 P2002 로 거절해버려서
--     incident 단위로 history 를 남길 수 없었다.
--   - 운영상의 의도는 "현재 처리 중인 같은 알람 row 는 하나뿐, resolved/done 된 뒤 재발하면 새 row" 이므로
--     partial unique index 로 표현한다.
--
-- 이 migration 은 idempotent 하도록 IF EXISTS / IF NOT EXISTS 를 사용한다.

-- 기존 단순 unique 제거 (prisma 가 만든 이름 그대로)
DROP INDEX IF EXISTS "alerts_fingerprint_key";

-- 조회용 일반 인덱스 (schema.prisma 의 @@index([fingerprint]) 와 매칭)
CREATE INDEX IF NOT EXISTS "alerts_fingerprint_idx" ON "alerts" ("fingerprint");

-- partial unique: active 한 같은 fingerprint 는 단 하나만 허용.
-- resolved / done 상태는 history 로 보고 unique 제약에서 제외한다.
CREATE UNIQUE INDEX IF NOT EXISTS "alerts_fingerprint_active_unique"
  ON "alerts" ("fingerprint")
  WHERE "fingerprint" IS NOT NULL
    AND "status" NOT IN ('resolved', 'done');
