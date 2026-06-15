-- partial unique 의 "active" 정의에서 done 을 제외한다 → 이제 resolved 만 예외.
--
-- 배경:
--   - done 은 "조치 완료, 단 Alertmanager 의 resolved 신호 미수신(해결 확인 대기)" 상태로, 종결이 아니다.
--     이 구간에도 문제는 계속 firing 중일 수 있고 Alertmanager 는 repeat_interval 마다 firing 을 재전송한다.
--   - 기존 인덱스/조회는 done 을 resolved 와 함께 예외로 둬서, done 상태의 재-firing 이 같은 알람을
--     찾지 못하고 새 active row 를 만들었다(같은 fingerprint 의 [done, unseen] 중복).
--   - 진짜 종결은 resolved 하나뿐이므로, "active 한 같은 fingerprint 는 하나" 제약에 done 도 포함시킨다.
--     done 상태에서 재-firing 이 오면 새 row 대신 기존 row 에 plan 을 append(→ unseen 으로 reopen)하게 된다.
--
-- 이 migration 은 idempotent 하도록 IF EXISTS / IF NOT EXISTS 를 사용한다.

-- 1) 기존 더러운 데이터 정리(reconcile).
--    더 빡빡해진 unique 인덱스를 만들려면, 같은 fingerprint 의 비-resolved row 가 둘 이상이면 안 된다.
--    과거 버그로 생긴 중복([done, unseen] 등)을 fingerprint 별로 가장 최신(id 최대) 한 건만 active 로 남기고
--    나머지는 resolved 로 닫는다(행/로그는 보존, resolution_type 은 NULL = legacy 로 분류 제외).
WITH ranked AS (
  SELECT id,
         row_number() OVER (PARTITION BY "fingerprint" ORDER BY id DESC) AS rn
  FROM "alerts"
  WHERE "fingerprint" IS NOT NULL
    AND "status" <> 'resolved'
)
UPDATE "alerts" a
SET "status" = 'resolved'
FROM ranked r
WHERE a.id = r.id
  AND r.rn > 1;

-- 2) 인덱스 재정의: done 을 더 이상 예외로 두지 않는다.
DROP INDEX IF EXISTS "alerts_fingerprint_active_unique";

CREATE UNIQUE INDEX IF NOT EXISTS "alerts_fingerprint_active_unique"
  ON "alerts" ("fingerprint")
  WHERE "fingerprint" IS NOT NULL
    AND "status" <> 'resolved';
