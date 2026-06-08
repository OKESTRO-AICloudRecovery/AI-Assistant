-- 노드 인벤토리. 알람이 한 번도 안 들어온 노드도 그리드에 "정상(초록)"으로 보여주기 위해 별도 테이블로 관리한다.
-- kind 는 host / cluster / deployment / pod 중 하나. 매칭 로직은 src/lib/nodes.ts 참조.
CREATE TABLE "nodes" (
  "id"          SERIAL PRIMARY KEY,
  "kind"        TEXT NOT NULL,
  "name"        TEXT NOT NULL,
  "group_name"  TEXT,
  "ip"          TEXT,
  "hostname"    TEXT,
  "cluster"     TEXT,
  "namespace"   TEXT,
  "metadata"    TEXT,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT NOW(),
  "updated_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT NOW()
);

CREATE INDEX "nodes_kind_idx"  ON "nodes" ("kind");
CREATE INDEX "nodes_group_idx" ON "nodes" ("group_name");
