"use client";

import Link from "next/link";
import { useState, useMemo } from "react";
import {
  NODE_KIND_LABEL,
  NODE_SEVERITY_LABEL,
  UNSET_GROUP_LABEL,
  type NodeKind,
  type NodeSeverity,
} from "@/lib/nodes";
import IsoCube from "./IsoCube";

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
};

const SEVERITIES: NodeSeverity[] = ["critical", "warning", "info", "none"];

// kind 별로 그룹 라벨에 칠할 pastel 색 (Instana 의 핑크/보라/연두 라벨 톤 차용)
const KIND_LABEL_COLOR: Record<NodeKind, { bg: string; fg: string }> = {
  host:       { bg: "#6ee7b7", fg: "#04241b" }, // light green
  cluster:    { bg: "#fda4af", fg: "#3f0a13" }, // light pink
  deployment: { bg: "#c4b5fd", fg: "#1e0e44" }, // light violet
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

const UNCLUSTERED_KEY = "__unclustered__";
const UNSET_GROUP_KEY = "__unset_group__";

type ClusterGroup = {
  key: string;            // 카드 key (cluster 노드 이름 / 그룹 이름 / UNCLUSTERED_KEY / UNSET_GROUP_KEY)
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
  deployments: Node[];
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
                ? "클러스터 카드를 클릭하면 그 클러스터에 속한 호스트와 Deployment 가 펼쳐집니다. 어떤 클러스터에도 속하지 않는 호스트는 \"Unclustered\" 그룹에 모입니다."
                : "그룹 카드를 클릭하면 그 그룹에 속한 클러스터·호스트·Deployment 가 펼쳐집니다. 그룹을 따로 설정하지 않은 노드는 \"(그룹 설정 안함)\" 카드로 모입니다."}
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
              />
            );
          })}
        </div>
      </div>

      {selectedNode && (
        <NodePanel node={selectedNode} onClose={() => setSelectedNodeId(null)} />
      )}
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
      deployments: [],
      severity: "none",
      activeCount: 0,
    });
    const a = accFor(n.name);
    for (const x of n.activeAlerts) a.alertIds.add(x.id);
    if (SEVERITY_RANK[n.severity] > SEVERITY_RANK[a.sev]) a.sev = n.severity;
  }

  const unclustered: ClusterGroup = {
    key: UNCLUSTERED_KEY,
    label: "Unclustered",
    isFallback: true,
    groupName: null,
    clusterNode: null,
    clusters: [],
    hosts: [],
    deployments: [],
    severity: "none",
    activeCount: 0,
  };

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
        deployments: [],
        severity: "none",
        activeCount: 0,
      };
      clusterByName.set(clusterName, g);
    }
    return g;
  };

  for (const n of nodes) {
    if (n.kind === "cluster") continue;
    let target: ClusterGroup;
    if (n.cluster) target = ensureCluster(n.cluster);
    else target = unclustered;

    if (n.kind === "host") target.hosts.push(n);
    else if (n.kind === "deployment") target.deployments.push(n);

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
  const uacc = acc.get(UNCLUSTERED_KEY);
  if (uacc) {
    unclustered.activeCount = uacc.alertIds.size;
    unclustered.severity = uacc.sev;
  }

  const ordered: ClusterGroup[] = [];
  for (const g of clusterByName.values()) ordered.push(g);
  ordered.sort((a, b) => a.label.localeCompare(b.label));
  if (unclustered.hosts.length + unclustered.deployments.length > 0) {
    ordered.push(unclustered);
  }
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
        deployments: [],
        severity: "none",
        activeCount: 0,
      };
      byKey.set(key, g);
    }
    return g;
  };

  for (const n of nodes) {
    const g = ensure(n);
    if (n.kind === "cluster") g.clusters.push(n);
    else if (n.kind === "host") g.hosts.push(n);
    else if (n.kind === "deployment") g.deployments.push(n);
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
}: {
  group: ClusterGroup;
  viewMode: ViewMode;
  open: boolean;
  onToggle: () => void;
  selectedId: number | null;
  hoveredId: number | null;
  onSelectNode: (id: number) => void;
  onHoverNode: (id: number | null) => void;
}) {
  const totalNodes =
    group.clusters.length + group.hosts.length + group.deployments.length;
  const accent = CARD_ACCENT_COLOR[group.severity];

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
      <button
        type="button"
        className="cluster-card__head"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={`cluster-body-${viewMode}-${group.key}`}
        style={{ borderTopColor: accent }}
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
            <strong>{group.deployments.length}</strong> Deployment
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

      {open && (
        <div
          className="cluster-card__body"
          id={`cluster-body-${viewMode}-${group.key}`}
        >
          {totalNodes === 0 ? (
            <p className="cluster-card__empty">
              {viewMode === "cluster"
                ? "이 클러스터에 등록된 호스트/Deployment 가 없습니다."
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
                />
              )}
              {group.deployments.length > 0 && (
                <ClusterSubSection
                  kind="deployment"
                  nodes={group.deployments}
                  selectedId={selectedId}
                  hoveredId={hoveredId}
                  onSelectNode={onSelectNode}
                  onHoverNode={onHoverNode}
                />
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

// 클러스터 카드 내부의 sub-section (호스트 / Deployment)
function ClusterSubSection({
  kind,
  nodes,
  selectedId,
  hoveredId,
  onSelectNode,
  onHoverNode,
}: {
  kind: NodeKind;
  nodes: Node[];
  selectedId: number | null;
  hoveredId: number | null;
  onSelectNode: (id: number) => void;
  onHoverNode: (id: number | null) => void;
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
          {nodes.length}개 노드 · {platforms.length}개 그룹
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
}: {
  platform: Platform;
  selectedId: number | null;
  hoveredId: number | null;
  onSelect: (id: number) => void;
  onHover: (id: number | null) => void;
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
        <span
          className="iso-platform__label"
          style={{ background: labelColor.bg, color: labelColor.fg }}
        >
          {labelText}
        </span>
        <span className="iso-platform__count">{platform.nodes.length}</span>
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

function NodePanel({ node, onClose }: { node: Node; onClose: () => void }) {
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
    </aside>
  );
}
