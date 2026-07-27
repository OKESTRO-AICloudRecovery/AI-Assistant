"use client";

import Link from "next/link";
import { useState, useMemo, useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  NODE_KIND_LABEL,
  NODE_SEVERITY_LABEL,
  UNSET_GROUP_LABEL,
  WORKLOAD_KINDS,
  isWorkloadKind,
  type NodeKind,
  type NodeSeverity,
} from "@/lib/nodes";
import IsoCube from "./IsoCube";
import { usePasswordGate } from "./PasswordGate";

// 비밀번호 모달을 띄워 검증된 비밀번호를 얻는 함수 (취소 시 null).
type RequestPassword = (title: string) => Promise<string | null>;

type SerializedAlert = {
  id: number;
  name: string;
  severity: string;
  status: string;
  instance: string;
  koSummary: string | null;
  createdAt: string;
  updatedAt: string;
};

type Node = {
  id: number;
  kind: NodeKind;
  name: string;
  group: string | null;
  ip: string | null;
  hostname: string | null;
  cluster: string | null;
  namespace: string | null;
  ownerId?: string | null;
  severity: NodeSeverity;
  activeCount: number;
  activeAlerts: SerializedAlert[];
  recentResolved: SerializedAlert[];
  // cluster 노드에만 의미 — 저장된 접속정보로 "다시 불러오기" 가능 여부 / 마지막 동기화 시각.
  hasConn: boolean;
  lastSyncAt: string | null;
};

// bulk-delete API 의 필터 — 주어진 필드를 AND 로 결합. cluster/group 은 null(미지정)도 유효값.
type DeleteFilter = {
  ids?: number[];
  kind?: NodeKind;
  cluster?: string | null;
  group?: string | null;
};

// 노드 클릭 시 라이브로 받아오는 Pod 정보 — /api/nodes/[id]/pods 응답 모양.
type PodInfo = {
  name: string;
  namespace: string;
  phase: string;
  ready: string;
  restarts: number;
  podIP: string | null;
  owner: string | null;
  startedAt: string | null;
};

const SEVERITIES: NodeSeverity[] = ["critical", "warning", "info", "none"];

// kind 별로 그룹 라벨에 칠할 pastel 색 (Instana 의 핑크/보라/연두 라벨 톤 차용)
const KIND_LABEL_COLOR: Record<NodeKind, { bg: string; fg: string }> = {
  host:        { bg: "#6ee7b7", fg: "#04241b" }, // light green
  cluster:     { bg: "#fda4af", fg: "#3f0a13" }, // light pink
  deployment:  { bg: "#c4b5fd", fg: "#1e0e44" }, // light violet
  statefulset: { bg: "#93c5fd", fg: "#0a2447" }, // light blue
  daemonset:   { bg: "#fcd9a8", fg: "#432a07" }, // light amber
};

// 카드/섹션의 개수 표시에 쓸 "단위" 단어 — Deployment 등은 노드가 아니므로 종류에 맞는 단어를 쓴다.
const KIND_UNIT: Record<NodeKind, string> = {
  host: "노드",
  cluster: "클러스터",
  deployment: "워크로드",
  statefulset: "워크로드",
  daemonset: "워크로드",
};

// 큐브 표면 색
const CUBE_FACE_COLOR: Record<NodeSeverity, string> = {
  critical: "#f87171",
  warning:  "#fcd34d",
  info:     "#7dd3fc",
  none:     "#86efac",
};

// 클러스터 카드 윗바 색 — severity 기반
const CARD_ACCENT_COLOR: Record<NodeSeverity, string> = {
  critical: "#ef4444",
  warning:  "#f59e0b",
  info:     "#0ea5e9",
  none:     "#16a34a",
};

const SEVERITY_RANK: Record<NodeSeverity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
  none: 0,
};

const UNSET_GROUP_KEY = "__unset_group__";

type ClusterGroup = {
  key: string;            // 카드 key (cluster 노드 이름 / 그룹 이름 / UNSET_GROUP_KEY)
  label: string;          // 카드에 보이는 라벨
  // "어디에도 속하지 않은" 폴백 카드 여부.
  //   cluster 보기: cluster 라벨이 없는 호스트 등이 모이는 Unclustered
  //   group   보기: group 라벨이 비어있는 노드들이 모이는 "(그룹 설정 안함)"
  isFallback: boolean;
  // cluster 보기에서만 의미 — 카드 헤더에 (group_name) 괄호로 함께 표시.
  groupName: string | null;
  clusterNode: Node | null;
  clusters: Node[];       // group 보기에서만 채움
  hosts: Node[];
  // Deployment / StatefulSet / DaemonSet 을 한데 담는다 (렌더 시 종류별로 다시 쪼갠다).
  workloads: Node[];
  severity: NodeSeverity;
  activeCount: number;
};

type ViewMode = "cluster" | "group";

// 메인 컴포넌트 — 보기 모드에 따라
//   cluster : 클러스터를 1차 분류로, 호스트/Deployment 가 그 안에 들어감
//   group   : 그룹(group_name)을 1차 분류로, 모든 종류(클러스터/호스트/Deployment)가 그 안에 들어감
// 한 번에 한 카드만 펼친다.
export default function NodesView({ nodes }: { nodes: Node[] }) {
  const [selectedNodeId, setSelectedNodeId] = useState<number | null>(null);
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("cluster");
  const [openCardKey, setOpenCardKey] = useState<string | null>(null);
  // 삭제 직전 계정 비밀번호 확인 모달.
  const { requestPassword, element: passwordGate } = usePasswordGate();

  const selectedNode =
    selectedNodeId != null ? nodes.find((n) => n.id === selectedNodeId) ?? null : null;

  const clusterGroups = useMemo(() => buildClusterGroups(nodes), [nodes]);
  const groupGroups = useMemo(() => buildGroupGroups(nodes), [nodes]);
  const cards = viewMode === "cluster" ? clusterGroups : groupGroups;

  return (
    <div className={`nodes-page${selectedNode ? "" : " nodes-page--no-panel"}`}>
      <div className="nodes-page__main">
        <header className="nodes-page__header">
          <div>
            <h1>Infrastructure</h1>
            <p className="nodes-page__sub">
              {viewMode === "cluster"
                ? "클러스터(cluster 필드가 있는 노드)만 카드로 보입니다. 카드를 클릭하면 그 클러스터에 속한 호스트와 워크로드(Deployment/StatefulSet/DaemonSet)가 펼쳐집니다. 클러스터에 속하지 않는 노드는 \"그룹별\" 보기에서 확인하세요."
                : "그룹 카드를 클릭하면 그 그룹에 속한 클러스터·호스트·워크로드가 펼쳐집니다. 클러스터 소속 노드는 그룹을 지정한 경우에만 여기에 함께 표시됩니다."}
            </p>
          </div>
          <div className="nodes-page__toolbar">
            <div className="view-toggle" role="tablist" aria-label="보기 기준">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "cluster"}
                className={`view-toggle__btn${viewMode === "cluster" ? " view-toggle__btn--active" : ""}`}
                onClick={() => {
                  setViewMode("cluster");
                  setOpenCardKey(null);
                }}
              >
                클러스터별
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "group"}
                className={`view-toggle__btn${viewMode === "group" ? " view-toggle__btn--active" : ""}`}
                onClick={() => {
                  setViewMode("group");
                  setOpenCardKey(null);
                }}
              >
                그룹별
              </button>
            </div>
            <div className="nodes-legend">
              {SEVERITIES.map((s) => (
                <span key={s} className="nodes-legend__item">
                  <span
                    className="nodes-legend__swatch"
                    style={{ background: CUBE_FACE_COLOR[s] }}
                  />
                  {NODE_SEVERITY_LABEL[s]}
                </span>
              ))}
            </div>
          </div>
        </header>

        <div className="cluster-cards">
          {cards.map((g) => {
            const open = openCardKey === g.key;
            return (
              <ClusterCard
                key={`${viewMode}:${g.key}`}
                group={g}
                viewMode={viewMode}
                open={open}
                onToggle={() =>
                  setOpenCardKey((cur) => (cur === g.key ? null : g.key))
                }
                selectedId={selectedNodeId}
                hoveredId={hoveredId}
                onSelectNode={(id) =>
                  setSelectedNodeId((cur) => (cur === id ? null : id))
                }
                onHoverNode={setHoveredId}
                onRequestPassword={requestPassword}
              />
            );
          })}
        </div>
      </div>

      {selectedNode && (
        <NodePanel
          node={selectedNode}
          onClose={() => setSelectedNodeId(null)}
          onRequestPassword={requestPassword}
        />
      )}

      {passwordGate}
    </div>
  );
}

// ---------- 그룹 빌더 ----------

// 한 클러스터 그룹의 activeCount / severity 는 그룹에 속한 모든 노드(클러스터 + 호스트 + Deployment)에
// 매칭된 알람의 union 집합 기준으로 계산한다.
// 같은 알람이 cluster 와 host 양쪽에 매칭돼도 알람 id 가 같으면 1건으로만 카운트된다.
function buildClusterGroups(nodes: Node[]): ClusterGroup[] {
  const clusterByName = new Map<string, ClusterGroup>();
  // 그룹별 union alert id / 최대 severity 를 따로 누적했다가 마지막에 ClusterGroup 으로 합친다.
  const acc = new Map<string, { alertIds: Set<number>; sev: NodeSeverity }>();
  const accFor = (key: string) => {
    let a = acc.get(key);
    if (!a) {
      a = { alertIds: new Set<number>(), sev: "none" };
      acc.set(key, a);
    }
    return a;
  };

  // 1) cluster 종류의 노드를 카드 1장씩 만든다.
  for (const n of nodes) {
    if (n.kind !== "cluster") continue;
    clusterByName.set(n.name, {
      key: n.name,
      label: n.name,
      isFallback: false,
      groupName: n.group,
      clusterNode: n,
      clusters: [],
      hosts: [],
      workloads: [],
      severity: "none",
      activeCount: 0,
    });
    const a = accFor(n.name);
    for (const x of n.activeAlerts) a.alertIds.add(x.id);
    if (SEVERITY_RANK[n.severity] > SEVERITY_RANK[a.sev]) a.sev = n.severity;
  }

  const ensureCluster = (clusterName: string): ClusterGroup => {
    let g = clusterByName.get(clusterName);
    if (!g) {
      g = {
        key: clusterName,
        label: clusterName,
        isFallback: false,
        groupName: null,
        clusterNode: null,
        clusters: [],
        hosts: [],
        workloads: [],
        severity: "none",
        activeCount: 0,
      };
      clusterByName.set(clusterName, g);
    }
    return g;
  };

  for (const n of nodes) {
    if (n.kind === "cluster") continue;
    // cluster 필드가 없는 노드(수동 등록·독립 노드)는 클러스터별 보기에서 제외한다.
    // → 그룹별 보기에서만 보인다. (예전의 "Unclustered" 폴백 카드는 더 이상 만들지 않음)
    if (!n.cluster) continue;
    const target = ensureCluster(n.cluster);

    if (n.kind === "host") target.hosts.push(n);
    else if (isWorkloadKind(n.kind)) target.workloads.push(n);

    const a = accFor(target.key);
    for (const x of n.activeAlerts) a.alertIds.add(x.id);
    if (SEVERITY_RANK[n.severity] > SEVERITY_RANK[a.sev]) a.sev = n.severity;
  }

  // 누적된 union 결과를 ClusterGroup 에 반영.
  for (const g of clusterByName.values()) {
    const a = acc.get(g.key);
    if (a) {
      g.activeCount = a.alertIds.size;
      g.severity = a.sev;
    }
  }

  const ordered: ClusterGroup[] = [];
  for (const g of clusterByName.values()) ordered.push(g);
  ordered.sort((a, b) => a.label.localeCompare(b.label));
  return ordered;
}

// 그룹(group_name) 을 1차 분류로 카드 묶음을 만든다.
// 모든 종류(cluster/host/deployment) 가 그 그룹에 속하면 함께 카드 안에 들어간다.
function buildGroupGroups(nodes: Node[]): ClusterGroup[] {
  const byKey = new Map<string, ClusterGroup>();
  const acc = new Map<string, { alertIds: Set<number>; sev: NodeSeverity }>();
  const accFor = (key: string) => {
    let a = acc.get(key);
    if (!a) {
      a = { alertIds: new Set<number>(), sev: "none" };
      acc.set(key, a);
    }
    return a;
  };
  const keyFor = (n: Node) => n.group ?? UNSET_GROUP_KEY;
  const labelFor = (n: Node) => n.group ?? UNSET_GROUP_LABEL;
  const ensure = (n: Node): ClusterGroup => {
    const key = keyFor(n);
    let g = byKey.get(key);
    if (!g) {
      g = {
        key,
        label: labelFor(n),
        isFallback: key === UNSET_GROUP_KEY,
        groupName: null,
        clusterNode: null,
        clusters: [],
        hosts: [],
        workloads: [],
        severity: "none",
        activeCount: 0,
      };
      byKey.set(key, g);
    }
    return g;
  };

  for (const n of nodes) {
    // 클러스터 소속 노드(cluster 필드 있음)는 그룹을 지정한 경우에만 그룹별 보기에 넣는다.
    // cluster 가 없는 독립 노드는 그룹 유무와 무관하게 항상 그룹별 보기에 표시.
    if (n.cluster && !n.group) continue;
    const g = ensure(n);
    if (n.kind === "cluster") g.clusters.push(n);
    else if (n.kind === "host") g.hosts.push(n);
    else if (isWorkloadKind(n.kind)) g.workloads.push(n);
    const a = accFor(g.key);
    for (const x of n.activeAlerts) a.alertIds.add(x.id);
    if (SEVERITY_RANK[n.severity] > SEVERITY_RANK[a.sev]) a.sev = n.severity;
  }
  for (const g of byKey.values()) {
    const a = acc.get(g.key);
    if (a) {
      g.activeCount = a.alertIds.size;
      g.severity = a.sev;
    }
  }
  const ordered = Array.from(byKey.values()).sort((a, b) => {
    // "(그룹 설정 안함)" 은 항상 마지막
    if (a.key === UNSET_GROUP_KEY) return 1;
    if (b.key === UNSET_GROUP_KEY) return -1;
    return a.label.localeCompare(b.label);
  });
  return ordered;
}

// ---------- 클러스터 카드 ----------

function ClusterCard({
  group,
  viewMode,
  open,
  onToggle,
  selectedId,
  hoveredId,
  onSelectNode,
  onHoverNode,
  onRequestPassword,
}: {
  group: ClusterGroup;
  viewMode: ViewMode;
  open: boolean;
  onToggle: () => void;
  selectedId: number | null;
  hoveredId: number | null;
  onSelectNode: (id: number) => void;
  onHoverNode: (id: number | null) => void;
  onRequestPassword: RequestPassword;
}) {
  const totalNodes =
    group.clusters.length + group.hosts.length + group.workloads.length;
  const accent = CARD_ACCENT_COLOR[group.severity];

  // "다시 불러오기" — 접속정보가 저장된 cluster 노드가 이 카드에 있을 때만 노출.
  // cluster 보기에선 group.clusterNode, group 보기에선 clusters[] 중 conn 이 있는 노드를 찾는다.
  const router = useRouter();
  const syncNode =
    group.clusterNode && group.clusterNode.hasConn
      ? group.clusterNode
      : group.clusters.find((c) => c.hasConn) ?? null;
  // 이 카드가 "다시 불러오기"(빠른 클러스터 불러오기) 버튼을 가질 자격이 있는지.
  // cluster 보기에선 Unclustered(폴백)를 제외한 모든 클러스터 카드, group 보기에선
  // 클러스터를 1개 이상 포함한 카드. 저장된 접속정보(토큰)가 없으면 버튼은 보이되
  // 클릭 시 안내 문구만 띄운다.
  // "다시 불러오기"는 클러스터별 보기의 (폴백이 아닌) 클러스터 카드에서만 노출한다.
  // 그룹별 보기에서는 한 카드에 여러 클러스터가 섞일 수 있어 동작 대상이 모호하므로 숨긴다.
  const canResync = viewMode === "cluster" && !group.isFallback;
  // 저장된 접속정보(토큰)가 있는지 — 없으면 "다시 불러오기"는 눌러도 안내만 뜨므로
  // 헤더에 "토큰 미저장" 배지를 달고 버튼을 흐리게 표시한다.
  const tokenSaved = !!syncNode;
  const [syncing, setSyncing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [savingGroup, setSavingGroup] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  async function onResync(nodeId: number) {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const res = await fetch(`/api/clusters/${nodeId}/sync`, { method: "POST" });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setSyncMsg(
          j?.detail ?? errorLabel(j?.error) ?? `다시 불러오기 실패 (${res.status})`,
        );
        return;
      }
      setSyncMsg(
        `갱신됨 · 추가 ${j.createdCount} · 제거 ${j.removedCount}`,
      );
      router.refresh();
    } catch (e) {
      setSyncMsg(e instanceof Error ? e.message : "다시 불러오기 실패");
    } finally {
      setSyncing(false);
    }
  }

  // 헤더의 "다시 불러오기" 클릭 — 저장된 접속정보(토큰)가 없으면 안내 문구만 띄운다.
  function onResyncClick() {
    if (!syncNode) {
      setSyncMsg("저장된 토큰 정보가 없습니다.");
      return;
    }
    onResync(syncNode.id);
  }

  // 이 카드에 보이는 모든 노드. 삭제는 이름/필드 매칭이 아니라 "보이는 id" 기준으로 해
  // 수동 등록 등 필드가 어긋난 경우에도 정확히 화면에 보이는 것만 지운다.
  const cardNodes: Node[] = [
    ...(group.clusterNode ? [group.clusterNode] : []),
    ...group.clusters,
    ...group.hosts,
    ...group.workloads,
  ];

  // 카드 전체 삭제 버튼 라벨.
  const cardDeleteLabel =
    viewMode === "cluster"
      ? group.isFallback
        ? "전체 삭제"
        : "클러스터 삭제"
      : "그룹 삭제";

  // 삭제 확인 메시지 — 클러스터 삭제는 "관련된 모든 데이터" 임을 분명히 알린다.
  const cardDeleteConfirm =
    viewMode === "cluster"
      ? group.isFallback
        ? `이 카드의 항목 ${cardNodes.length}개를 모두 삭제할까요? 되돌릴 수 없습니다.`
        : `클러스터 '${group.label}' 와 관련된 모든 데이터 ${cardNodes.length}개(클러스터·호스트·워크로드 노드 및 저장된 접속정보)를 삭제할까요? 되돌릴 수 없습니다.`
      : `그룹 '${group.label}' 의 모든 항목 ${cardNodes.length}개를 삭제할까요? 되돌릴 수 없습니다.`;

  async function runDelete(filter: DeleteFilter, confirmMsg: string) {
    const password = await onRequestPassword(confirmMsg);
    if (password == null) return; // 취소
    setDeleting(true);
    setSyncMsg(null);
    try {
      const res = await fetch("/api/nodes/bulk-delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...filter, password }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setSyncMsg(errorLabel(j?.error) ?? `삭제 실패 (${res.status})`);
        return;
      }
      setSyncMsg(`삭제됨 · ${j.deletedCount}건`);
      router.refresh();
    } catch (e) {
      setSyncMsg(e instanceof Error ? e.message : "삭제 실패");
    } finally {
      setDeleting(false);
    }
  }

  // 플랫폼 카드의 그룹 라벨 클릭 → 그 카드에 속한 노드들의 group 을 한 번에 지정한다.
  // (자동 가져오기로 "(미분류)" 로 들어온 노드를 홈에서 바로 분류하기 위함)
  // bulk-update API 는 없으므로 기존 PATCH /api/nodes/[id] 를 노드별로 호출한다.
  async function runSetGroup(ids: number[], currentGroup: string | null) {
    const input = window.prompt(
      `이 카드 ${ids.length}개 항목의 그룹 이름을 입력하세요. (비우면 미분류)`,
      currentGroup ?? "",
    );
    if (input == null) return; // 취소
    const nextGroup = input.trim() === "" ? null : input.trim();
    if (nextGroup === (currentGroup ?? null)) return; // 변경 없음
    setSavingGroup(true);
    setSyncMsg(null);
    try {
      const results = await Promise.all(
        ids.map((id) =>
          fetch(`/api/nodes/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ group: nextGroup }),
          }),
        ),
      );
      const failed = results.filter((r) => !r.ok).length;
      if (failed > 0) {
        setSyncMsg(
          `그룹 설정 일부 실패 · ${ids.length - failed}/${ids.length}건 반영`,
        );
      } else {
        setSyncMsg(`그룹 설정됨 · ${nextGroup ?? "(미분류)"} · ${ids.length}건`);
      }
      router.refresh();
    } catch (e) {
      setSyncMsg(e instanceof Error ? e.message : "그룹 설정 실패");
    } finally {
      setSavingGroup(false);
    }
  }

  // 클러스터 보기 카드 — 헤더에 (그룹 이름) 괄호로 함께 보여준다.
  // group_name 이 비어 있으면 "(그룹 설정 안함)" 으로 표기.
  const groupSuffix =
    viewMode === "cluster" && !group.isFallback
      ? group.groupName ?? UNSET_GROUP_LABEL
      : null;

  const fallbackTag = group.isFallback
    ? viewMode === "cluster"
      ? "클러스터 미지정"
      : "그룹 미지정"
    : null;

  return (
    <section className={`cluster-card${open ? " cluster-card--open" : ""}`}>
      <div className="cluster-card__head-wrap" style={{ borderTopColor: accent }}>
        <button
          type="button"
          className="cluster-card__head"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={`cluster-body-${viewMode}-${group.key}`}
        >
          <div className="cluster-card__title-row">
            <span
              className="cluster-card__sev-dot"
              style={{ background: CUBE_FACE_COLOR[group.severity] }}
              aria-hidden
            />
            <h2 className="cluster-card__title">{group.label}</h2>
            {groupSuffix && (
              <span className="cluster-card__group-suffix">({groupSuffix})</span>
            )}
            {fallbackTag && (
              <span className="cluster-card__tag">{fallbackTag}</span>
            )}
            {viewMode === "cluster" && canResync && !tokenSaved && (
              <span className="cluster-card__tag cluster-card__tag--notoken">
                토큰 미저장
              </span>
            )}
          </div>
          <div className="cluster-card__meta">
            {viewMode === "group" && (
              <span className="cluster-card__stat">
                <strong>{group.clusters.length}</strong> 클러스터
              </span>
            )}
            <span className="cluster-card__stat">
              <strong>{group.hosts.length}</strong> 호스트
            </span>
            <span className="cluster-card__stat">
              <strong>{group.workloads.length}</strong> 워크로드
            </span>
            <span
              className={`cluster-card__active${group.activeCount > 0 ? " cluster-card__active--has" : ""}`}
            >
              활성 알람 <strong>{group.activeCount}</strong>
            </span>
          </div>
          <div className="cluster-card__chevron" aria-hidden>
            {open ? "▾" : "▸"}
          </div>
        </button>

        {/* 큰 카드(클러스터) 단위 동작 — 토글 버튼 밖 헤더 우측에 둬서
            펼친 카드 안의 작은 카드(워크로드)들을 아래로 밀지 않게 한다. */}
        {(canResync || cardNodes.length > 0) && (
          <div className="cluster-card__head-actions">
            {canResync && (
              <button
                type="button"
                className={`btn cluster-card__toolbar-btn${tokenSaved ? "" : " cluster-card__toolbar-btn--muted"}`}
                onClick={onResyncClick}
                disabled={syncing || deleting}
                title={
                  tokenSaved
                    ? "저장된 접속정보로 노드/워크로드 인벤토리를 다시 불러옵니다."
                    : "저장된 토큰이 없습니다. 클러스터 자동 가져오기에서 접속정보 저장을 켜고 등록하세요."
                }
              >
                {syncing ? "불러오는 중…" : "↻ 다시 불러오기"}
              </button>
            )}
            {cardNodes.length > 0 && (
              <button
                type="button"
                className="btn btn--danger cluster-card__toolbar-btn"
                onClick={() =>
                  runDelete({ ids: cardNodes.map((n) => n.id) }, cardDeleteConfirm)
                }
                disabled={deleting || syncing}
                title={`${cardDeleteLabel} — 이 카드의 항목을 모두 삭제`}
              >
                {deleting ? "삭제 중…" : `🗑 ${cardDeleteLabel}`}
              </button>
            )}
          </div>
        )}
      </div>

      {(syncMsg || (canResync && syncNode?.lastSyncAt)) && (
        <div className="cluster-card__head-msg">
          {syncMsg ??
            `마지막 동기화 ${new Date(syncNode!.lastSyncAt!).toLocaleString()}`}
        </div>
      )}

      {open && (
        <div
          className="cluster-card__body"
          id={`cluster-body-${viewMode}-${group.key}`}
        >
          {totalNodes === 0 ? (
            <p className="cluster-card__empty">
              {viewMode === "cluster"
                ? "이 클러스터에 등록된 호스트/워크로드 가 없습니다."
                : "이 그룹에 속한 노드가 없습니다."}
            </p>
          ) : (
            <>
              {group.clusters.length > 0 && (
                <ClusterSubSection
                  kind="cluster"
                  nodes={group.clusters}
                  selectedId={selectedId}
                  hoveredId={hoveredId}
                  onSelectNode={onSelectNode}
                  onHoverNode={onHoverNode}
                  onDeleteNodes={(ids, msg) => runDelete({ ids }, msg)}
                  onSetGroup={(ids, cur) => runSetGroup(ids, cur)}
                  busy={deleting || syncing || savingGroup}
                />
              )}
              {group.hosts.length > 0 && (
                <ClusterSubSection
                  kind="host"
                  nodes={group.hosts}
                  selectedId={selectedId}
                  hoveredId={hoveredId}
                  onSelectNode={onSelectNode}
                  onHoverNode={onHoverNode}
                  onDeleteNodes={(ids, msg) => runDelete({ ids }, msg)}
                  onSetGroup={(ids, cur) => runSetGroup(ids, cur)}
                  busy={deleting || syncing || savingGroup}
                />
              )}
              {WORKLOAD_KINDS.map((kind) => {
                const items = group.workloads.filter((w) => w.kind === kind);
                if (items.length === 0) return null;
                return (
                  <ClusterSubSection
                    key={kind}
                    kind={kind}
                    nodes={items}
                    selectedId={selectedId}
                    hoveredId={hoveredId}
                    onSelectNode={onSelectNode}
                    onHoverNode={onHoverNode}
                    onDeleteNodes={(ids, msg) => runDelete({ ids }, msg)}
                    onSetGroup={(ids, cur) => runSetGroup(ids, cur)}
                    busy={deleting || syncing || savingGroup}
                  />
                );
              })}
            </>
          )}
        </div>
      )}
    </section>
  );
}

// 클러스터 카드 내부의 sub-section (호스트 / 워크로드)
function ClusterSubSection({
  kind,
  nodes,
  selectedId,
  hoveredId,
  onSelectNode,
  onHoverNode,
  onDeleteNodes,
  onSetGroup,
  busy,
}: {
  kind: NodeKind;
  nodes: Node[];
  selectedId: number | null;
  hoveredId: number | null;
  onSelectNode: (id: number) => void;
  onHoverNode: (id: number | null) => void;
  onDeleteNodes: (ids: number[], confirmMsg: string) => void;
  onSetGroup: (ids: number[], currentGroup: string | null) => void;
  busy: boolean;
}) {
  // group(라벨) 별로 묶어 platform 카드로 보여준다 — 기존 NodesView 의 플랫폼 렌더 활용.
  const platforms = useMemo(() => buildPlatforms(nodes), [nodes]);
  const kindColor = KIND_LABEL_COLOR[kind];
  return (
    <div className="cluster-sub">
      <header className="cluster-sub__head">
        <span
          className="cluster-sub__chip"
          style={{ background: kindColor.bg, color: kindColor.fg }}
        >
          {NODE_KIND_LABEL[kind]}
        </span>
        <span className="cluster-sub__count">
          {nodes.length}개 {KIND_UNIT[kind]} · {platforms.length}개 그룹
        </span>
      </header>
      <div className="iso-section__body">
        {platforms.map((p) => (
          <PlatformBlock
            key={p.key}
            platform={p}
            selectedId={selectedId}
            hoveredId={hoveredId}
            onSelect={onSelectNode}
            onHover={onHoverNode}
            onDeleteNodes={onDeleteNodes}
            onSetGroup={onSetGroup}
            busy={busy}
          />
        ))}
      </div>
    </div>
  );
}

// ---------- Platform 렌더링 (기존 NodesView 와 동일) ----------

type Platform = {
  key: string;
  kind: NodeKind;
  group: string | null;
  nodes: Node[];
};

const UNGROUPED = "__ungrouped__";

type PlatformLayout = {
  tileW: number;
  cubeSize: number;
  colsCap: number;
  minSvgW: number;
  minSvgH: number;
};

function pickLayout(total: number): PlatformLayout {
  if (total >= 26) {
    return { tileW: 38, cubeSize: 22, colsCap: 12, minSvgW: 220, minSvgH: 110 };
  }
  if (total >= 10) {
    return { tileW: 50, cubeSize: 30, colsCap: 8, minSvgW: 240, minSvgH: 120 };
  }
  return { tileW: 64, cubeSize: 40, colsCap: 5, minSvgW: 260, minSvgH: 140 };
}

function buildPlatforms(nodes: Node[]): Platform[] {
  const byKey = new Map<string, Platform>();
  for (const n of nodes) {
    const key = `${n.kind}::${n.group ?? UNGROUPED}`;
    let p = byKey.get(key);
    if (!p) {
      p = { key, kind: n.kind, group: n.group, nodes: [] };
      byKey.set(key, p);
    }
    p.nodes.push(n);
  }
  return Array.from(byKey.values()).sort((a, b) => {
    const ga = a.group ?? "￿";
    const gb = b.group ?? "￿";
    return ga.localeCompare(gb);
  });
}

function PlatformBlock({
  platform,
  selectedId,
  hoveredId,
  onSelect,
  onHover,
  onDeleteNodes,
  onSetGroup,
  busy,
}: {
  platform: Platform;
  selectedId: number | null;
  hoveredId: number | null;
  onSelect: (id: number) => void;
  onHover: (id: number | null) => void;
  onDeleteNodes: (ids: number[], confirmMsg: string) => void;
  onSetGroup: (ids: number[], currentGroup: string | null) => void;
  busy: boolean;
}) {
  const total = platform.nodes.length;
  const layout = pickLayout(total);
  const { tileW, cubeSize, colsCap } = layout;
  const tileH = tileW / 2;
  const cols = Math.min(colsCap, Math.max(1, Math.ceil(Math.sqrt(total))));
  const rows = Math.max(1, Math.ceil(total / cols));
  const padTiles = 0.7;

  type Cell = { n: Node; col: number; row: number; cx: number; cy: number };
  const cells: Cell[] = platform.nodes.map((n, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cx = (col - row) * (tileW / 2);
    const cy = (col + row) * (tileH / 2);
    return { n, col, row, cx, cy };
  });
  cells.sort((a, b) => (a.col + a.row) - (b.col + b.row));

  const padW = padTiles * tileW;
  const padH = padTiles * tileH;
  const platN = { x: 0, y: -tileH / 2 - padH };
  const platE = { x: cols * (tileW / 2) + padW, y: (cols - 1) * (tileH / 2) };
  const platS = { x: (cols - rows) * (tileW / 2), y: (cols + rows - 1) * (tileH / 2) + tileH / 2 + padH };
  const platW = { x: -rows * (tileW / 2) - padW, y: (rows - 1) * (tileH / 2) };

  const minX = platW.x - 6;
  const maxX = platE.x + 6;
  const minY = platN.y - cubeSize - 28;
  const maxY = platS.y + 6;
  const w = maxX - minX;
  const h = maxY - minY;

  const labelColor = KIND_LABEL_COLOR[platform.kind];
  const labelText = platform.group ?? "(미분류)";

  return (
    <div className="iso-platform">
      <div className="iso-platform__head">
        <span className="iso-platform__kind">{NODE_KIND_LABEL[platform.kind]}</span>
        <button
          type="button"
          className="iso-platform__label iso-platform__label--btn"
          style={{ background: labelColor.bg, color: labelColor.fg }}
          onClick={() =>
            onSetGroup(
              platform.nodes.map((n) => n.id),
              platform.group,
            )
          }
          disabled={busy}
          title="클릭해 이 카드의 그룹을 설정"
          aria-label={`이 ${NODE_KIND_LABEL[platform.kind]} 카드의 그룹 설정 (현재: ${labelText})`}
        >
          {labelText}
        </button>
        <span className="iso-platform__count">{platform.nodes.length}</span>
        <button
          type="button"
          className="btn btn--danger iso-platform__delete"
          onClick={() =>
            onDeleteNodes(
              platform.nodes.map((n) => n.id),
              `'${labelText}' ${NODE_KIND_LABEL[platform.kind]} 카드의 항목 ${platform.nodes.length}개를 삭제할까요? 되돌릴 수 없습니다.`,
            )
          }
          disabled={busy}
          title={`이 ${NODE_KIND_LABEL[platform.kind]} 카드의 항목 ${platform.nodes.length}개를 삭제`}
          aria-label="이 카드 삭제"
        >
          🗑
        </button>
      </div>
      <svg
        viewBox={`${minX} ${minY} ${w} ${h}`}
        className="iso-platform__svg"
        width={Math.max(layout.minSvgW, w)}
        height={Math.max(layout.minSvgH, h)}
      >
        <polygon
          className="iso-platform__floor"
          points={`${platN.x},${platN.y} ${platE.x},${platE.y} ${platS.x},${platS.y} ${platW.x},${platW.y}`}
          strokeWidth={0.9}
          strokeDasharray="3 3"
        />
        {cells.map((c) => (
          <IsoCube
            key={c.n.id}
            cx={c.cx}
            cy={c.cy}
            size={cubeSize}
            height={1}
            color={CUBE_FACE_COLOR[c.n.severity]}
            selected={c.n.id === selectedId}
            onClick={() => onSelect(c.n.id)}
            onPointerEnter={() => onHover(c.n.id)}
            onPointerLeave={() => onHover(null)}
            title={`${c.n.name} (${NODE_SEVERITY_LABEL[c.n.severity]}${c.n.activeCount > 0 ? `, 활성 ${c.n.activeCount}` : ""})`}
            label={c.n.name}
            showLabel={c.n.id === hoveredId || c.n.id === selectedId}
          />
        ))}
        {cells
          .filter((c) => c.n.activeCount > 0)
          .map((c) => (
            <g key={`b-${c.n.id}`} pointerEvents="none">
              <circle
                cx={c.cx + 8}
                cy={c.cy - cubeSize - 2}
                r={6.5}
                fill="#fff"
                stroke={CUBE_FACE_COLOR[c.n.severity]}
                strokeWidth={1.5}
              />
              <text
                x={c.cx + 8}
                y={c.cy - cubeSize - 2}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize="8"
                fontWeight="800"
                fill="#0f172a"
              >
                {c.n.activeCount}
              </text>
            </g>
          ))}
      </svg>
    </div>
  );
}

// ---------- 우측 노드 상세 패널 ----------

// sync/pods API 의 error 코드 → 사람이 읽는 메시지.
function errorLabel(code?: string): string | undefined {
  switch (code) {
    case "no_stored_conn":
      return "이 클러스터에 저장된 접속정보가 없습니다. '클러스터 자동 가져오기'에서 접속정보 저장을 켜고 다시 등록하세요.";
    case "discover_failed":
      return "클러스터 API 호출 실패";
    case "pods_failed":
      return "Pod 조회 실패";
    case "not_a_host_node":
      return "호스트(워커 노드)만 Pod 를 조회할 수 있습니다.";
    case "node_has_no_cluster":
      return "이 노드에 클러스터 정보가 없습니다.";
    case "no_selector":
    case "empty_ids":
      return "삭제 대상이 지정되지 않았습니다.";
    case undefined:
      return undefined;
    default:
      return code;
  }
}

const PHASE_COLOR: Record<string, string> = {
  Running: "#16a34a",
  Succeeded: "#2563eb",
  Pending: "#f59e0b",
  Failed: "#dc2626",
  Unknown: "#6b7280",
};

// host 노드의 Pod 목록을 라이브로 받아와 보여주는 섹션.
// NodePanel 에서 key={node.id} 로 렌더해 노드가 바뀌면 통째로 remount 된다
// → loading 초기값(true)이 자동으로 리셋되므로 effect 안에서 동기 setState 를 하지 않는다.
function NodePodList({ node }: { node: Node }) {
  const [pods, setPods] = useState<PodInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  function reload() {
    // 이벤트 핸들러 안에서의 setState 는 안전 — 새로고침 누를 때만 상태를 초기화한다.
    setLoading(true);
    setError(null);
    setPods(null);
    setReloadKey((k) => k + 1);
  }

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/nodes/${node.id}/pods`)
      .then(async (r) => {
        const j = await r.json().catch(() => null);
        if (!r.ok) {
          throw new Error(
            errorLabel(j?.error) ?? j?.detail ?? `Pod 조회 실패 (${r.status})`,
          );
        }
        return j as { pods: PodInfo[] };
      })
      .then((j) => {
        if (!cancelled) setPods(j.pods);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Pod 조회 실패");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [node.id, reloadKey]);

  return (
    <div className="node-panel__pods">
      <div className="node-panel__section-title node-panel__pods-head">
        <span>Pods{pods ? ` (${pods.length})` : ""}</span>
        <button
          type="button"
          className="node-panel__pods-reload"
          onClick={reload}
          disabled={loading}
        >
          {loading ? "불러오는 중…" : "↻"}
        </button>
      </div>
      {error ? (
        <p className="node-panel__empty">{error}</p>
      ) : loading && !pods ? (
        <p className="node-panel__empty">Pod 를 불러오는 중…</p>
      ) : pods && pods.length === 0 ? (
        <p className="node-panel__empty">이 노드에 떠 있는 Pod 가 없습니다.</p>
      ) : (
        <ul className="node-panel__pod-list">
          {pods?.map((p) => (
            <li key={`${p.namespace}/${p.name}`} className="node-panel__pod">
              <div className="node-panel__pod-top">
                <span
                  className="node-panel__pod-phase"
                  style={{ background: PHASE_COLOR[p.phase] ?? PHASE_COLOR.Unknown }}
                  title={p.phase}
                />
                <span className="node-panel__pod-name">{p.name}</span>
              </div>
              <div className="node-panel__pod-meta">
                {p.namespace} · {p.ready}
                {p.restarts > 0 ? ` · 재시작 ${p.restarts}` : ""}
                {p.owner ? ` · ${p.owner}` : ""}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function NodePanel({
  node,
  onClose,
  onRequestPassword,
}: {
  node: Node;
  onClose: () => void;
  onRequestPassword: RequestPassword;
}) {
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);

  async function onDelete() {
    const password = await onRequestPassword(
      `'${node.name}' (${NODE_KIND_LABEL[node.kind]}) 노드를 삭제할까요? 되돌릴 수 없습니다.`,
    );
    if (password == null) return; // 취소
    setDeleting(true);
    try {
      const res = await fetch(`/api/nodes/${node.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        window.alert(res.status === 401 ? "비밀번호가 일치하지 않습니다." : `삭제 실패 (${res.status})`);
        return;
      }
      onClose();
      router.refresh();
    } catch {
      window.alert("삭제 실패");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <aside className="node-panel">
      <div className="node-panel__header">
        <div>
          <span
            className="node-panel__chip"
            style={{ background: CUBE_FACE_COLOR[node.severity], color: "#0f172a" }}
          >
            {NODE_SEVERITY_LABEL[node.severity]}
          </span>
          <h3 className="node-panel__title">{node.name}</h3>
        </div>
        <button type="button" className="node-panel__close" onClick={onClose} aria-label="닫기">
          ×
        </button>
      </div>

      <dl className="node-panel__meta">
        <dt>종류</dt>
        <dd>{NODE_KIND_LABEL[node.kind]}</dd>
        {node.group && (
          <>
            <dt>그룹</dt>
            <dd>{node.group}</dd>
          </>
        )}
        {node.ip && (
          <>
            <dt>IP</dt>
            <dd>{node.ip}</dd>
          </>
        )}
        {node.hostname && (
          <>
            <dt>Hostname</dt>
            <dd>{node.hostname}</dd>
          </>
        )}
        {node.cluster && (
          <>
            <dt>Cluster</dt>
            <dd>{node.cluster}</dd>
          </>
        )}
        {node.namespace && (
          <>
            <dt>Namespace</dt>
            <dd>{node.namespace}</dd>
          </>
        )}
      </dl>

      {node.kind === "host" && <NodePodList key={node.id} node={node} />}

      <div className="node-panel__section-title">활성 알람 ({node.activeAlerts.length})</div>
      {node.activeAlerts.length === 0 ? (
        <p className="node-panel__empty">활성 알람이 없습니다.</p>
      ) : (
        <ul className="node-panel__alert-list">
          {node.activeAlerts.map((a) => (
            <li key={a.id} className="node-panel__alert">
              <Link href={`/alerts/${a.id}`}>
                <strong>[{a.id}]</strong> {a.name}
                <div className="node-panel__alert-meta">
                  {a.severity} · {a.status} · {a.instance}
                </div>
                {a.koSummary && (
                  <div className="node-panel__alert-meta">{a.koSummary}</div>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}

      {node.recentResolved.length > 0 && (
        <>
          <div className="node-panel__section-title">최근 해결된 알람</div>
          <ul className="node-panel__alert-list">
            {node.recentResolved.map((a) => (
              <li key={a.id} className="node-panel__alert">
                <Link href={`/alerts/${a.id}`}>
                  <strong>[{a.id}]</strong> {a.name}
                  <div className="node-panel__alert-meta">
                    {a.severity} · {new Date(a.updatedAt).toLocaleString()}
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="node-panel__footer">
        <button
          type="button"
          className="btn btn--danger node-panel__delete"
          onClick={onDelete}
          disabled={deleting}
        >
          {deleting ? "삭제 중…" : "이 노드 삭제"}
        </button>
      </div>
    </aside>
  );
}
