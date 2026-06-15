"use client";

import { useState } from "react";
import type { ConnInfo } from "@/lib/clusterConn";
import ClusterConnForm from "./ClusterConnForm";
import { usePagination, PaginationControls } from "../Pagination";

export type ClusterTarget = {
  id: number;
  name: string;
  group: string | null;
  conn: ConnInfo;
};

// 관측 대상(cluster 노드)들의 접속정보를 카드로 보고 편집하는 패널 (Step ②).
// 직접 등록(create)은 Step ①(RegisterTarget)로 옮겼고, 여기선 목록 + 편집만 한다.
export default function ClusterTargets({ targets }: { targets: ClusterTarget[] }) {
  const [editing, setEditing] = useState<ClusterTarget | null>(null);
  const { pageItems, page, setPage, totalPages, total } = usePagination(targets, 20);

  if (targets.length === 0) {
    return (
      <p className="cluster-import__field-hint">
        아직 등록된 관측 대상이 없습니다. 위 <strong>①</strong> 에서 자동 가져오기 또는 직접 등록으로
        추가하세요.
      </p>
    );
  }

  return (
    <div className="cluster-targets">
      <div className="cluster-targets__count">총 {total}개</div>
      <ul className="cluster-targets__grid">
        {pageItems.map((t) => (
          <li key={t.id} className="cluster-targets__card">
            <div className="cluster-targets__card-head">
              <span className="cluster-targets__name">{t.name}</span>
              {t.group && <span className="cluster-targets__group">{t.group}</span>}
            </div>
            <div className="cluster-targets__badges">
              <Badge on={!!t.conn.k8s} label="K8s" />
              <Badge on={!!t.conn.prometheus} label="Prometheus" />
              <Badge on={!!t.conn.loki} label="Loki" />
            </div>
            <button
              type="button"
              className="btn cluster-targets__edit"
              onClick={() => setEditing((cur) => (cur?.id === t.id ? null : t))}
            >
              {editing?.id === t.id ? "편집 닫기" : "접속정보 편집"}
            </button>
          </li>
        ))}
      </ul>

      <PaginationControls page={page} totalPages={totalPages} onChange={setPage} />

      {editing && (
        <ClusterConnForm
          mode="edit"
          clusterId={editing.id}
          name={editing.name}
          initial={editing.conn}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function Badge({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      className={`cluster-targets__badge${on ? " cluster-targets__badge--on" : " cluster-targets__badge--off"}`}
    >
      {label} {on ? "✓" : "—"}
    </span>
  );
}
