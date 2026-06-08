-- 노드에 소유자(owner_id) 컬럼 추가.
-- 로그인한 사용자가 본인이 등록한 노드만 보고/관리할 수 있도록 분리하기 위한 변경.
-- 기존 row 는 가장 먼저 만들어진 사용자(보통 admin)에게 모두 귀속시킨다.
ALTER TABLE "nodes" ADD COLUMN "owner_id" VARCHAR(50);

-- 기존 노드 → 첫 사용자에게 일괄 귀속. 사용자가 한 명도 없으면 NULL 그대로 둔다.
UPDATE "nodes"
SET "owner_id" = (
  SELECT "id" FROM "users" ORDER BY "created_at" ASC LIMIT 1
)
WHERE "owner_id" IS NULL;

-- 사용자 삭제 시 노드까지 같이 지우진 않고 owner 만 분리 (히스토리 보존).
ALTER TABLE "nodes"
  ADD CONSTRAINT "nodes_owner_id_fkey"
  FOREIGN KEY ("owner_id") REFERENCES "users"("id")
  ON UPDATE CASCADE ON DELETE SET NULL;

CREATE INDEX "nodes_owner_id_idx" ON "nodes" ("owner_id");
