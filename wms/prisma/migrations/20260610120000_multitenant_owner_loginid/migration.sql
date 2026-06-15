-- 멀티테넌트 격리 + ULID 식별자 분리.
-- 배경: 알람을 계정(고객사)별로 격리하려면 알람이 어느 계정 것인지 알아야 한다. 인입 시
-- 각 환경 Prometheus 의 external_labels.account(= 그 고객사 User.id)로 alerts.owner_id 를 채운다.
-- 또한 account 값으로 노출되는 식별자를 username 대신 불투명한 ULID 로 쓰기 위해 User.id 를
-- ULID 로 전환하고(컬럼 타입은 그대로 VARCHAR(50)), 사람이 입력하는 로그인 아이디는 login_id 로 분리한다.

-- ── users.login_id (로그인용 사람이 읽는 아이디) ──
ALTER TABLE "users" ADD COLUMN "login_id" VARCHAR(50);
-- 기존 사용자: 과거 id(= 로그인 아이디로 쓰이던 값)를 그대로 login_id 로 옮긴다.
UPDATE "users" SET "login_id" = "id" WHERE "login_id" IS NULL;
ALTER TABLE "users" ALTER COLUMN "login_id" SET NOT NULL;
CREATE UNIQUE INDEX "users_login_id_key" ON "users" ("login_id");

-- ── alerts.owner_id (소유 고객사 계정) ──
-- nullable: account 라벨이 없는 알람은 NULL → 기존처럼 노드 매칭으로만 표시(호환).
ALTER TABLE "alerts" ADD COLUMN "owner_id" VARCHAR(50);
ALTER TABLE "alerts"
  ADD CONSTRAINT "alerts_owner_id_fkey"
  FOREIGN KEY ("owner_id") REFERENCES "users"("id")
  ON UPDATE CASCADE ON DELETE SET NULL;
CREATE INDEX "alerts_owner_id_idx" ON "alerts" ("owner_id");
