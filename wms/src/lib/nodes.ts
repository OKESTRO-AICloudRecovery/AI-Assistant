import { prisma } from "./prisma";
import type { AlertStatus } from "./stats";
import { hasStoredConn, getLastSyncAt } from "./clusterConn";

// 그리드 셀의 색을 결정하는 severity 단계.
// "none" 은 활성 알람이 하나도 없는 정상 상태.
export type NodeSeverity = "critical" | "warning" | "info" | "none";

// Pod 종류는 의도적으로 제외 — 워크로드가 만드는 Pod 이름은 재배포마다 바뀌어 사전 등록이 무의미하다.
// 대신 워크로드(Deployment/StatefulSet/DaemonSet) 단위 노드가 pod 라벨에서 이름을 추론해 자동 매칭한다.
//
// Deployment / StatefulSet / DaemonSet 은 모두 Pod 를 관리하는 같은 계층의 워크로드 컨트롤러다.
export type WorkloadKind = "deployment" | "statefulset" | "daemonset";
export type NodeKind = "host" | "cluster" | WorkloadKind;

export const WORKLOAD_KINDS: WorkloadKind[] = [
  "deployment",
  "statefulset",
  "daemonset",
];

export const NODE_KINDS: NodeKind[] = [
  "host",
  "cluster",
  "deployment",
  "statefulset",
  "daemonset",
];

export const NODE_KIND_LABEL: Record<NodeKind, string> = {
  host: "호스트",
  // K8s 클러스터뿐 아니라 docker compose 등 비-K8s 인프라의 "관측 환경"(Prometheus/Loki 접속정보
  // 보관 + 알람 cluster 라벨 매칭 단위)도 이 종류로 저장되므로 "클러스터/환경" 으로 표기한다.
  cluster: "클러스터/환경",
  deployment: "Deployment",
  statefulset: "StatefulSet",
  daemonset: "DaemonSet",
};

export function isWorkloadKind(kind: string): kind is WorkloadKind {
  return kind === "deployment" || kind === "statefulset" || kind === "daemonset";
}

// 그룹 미지정 노드를 화면에 보여줄 때 쓰는 공용 라벨.
// 클러스터 카드 옆 괄호, 노드 관리 표, 필터 셀렉트, "그룹별 보기" 섹션 모두 같은 문구.
export const UNSET_GROUP_LABEL = "(그룹 설정 안함)";

// 노드 식별에 쓰는 알람 라벨 — 알람 페이로드(JSON 문자열)에서 추출한 것 + alerts.instance fallback.
// host hint 가 instance 외에도 여러 라벨에 흩어져 들어오므로 모두 모은다 (node, targetHost, internal_ip).
export type AlertLabelView = {
  instance?: string;
  cluster?: string;
  namespace?: string;
  pod?: string;
  deployment?: string;
  statefulset?: string;
  daemonset?: string;
  node?: string;
  targetHost?: string;
  internalIp?: string;
};

function pickString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function parseLabels(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function extractLabels(alert: {
  labels: string | null;
  instance: string;
}): AlertLabelView {
  const l = parseLabels(alert.labels);
  return {
    instance: pickString(l, "instance") ?? alert.instance,
    cluster: pickString(l, "cluster"),
    namespace: pickString(l, "namespace"),
    pod: pickString(l, "pod"),
    deployment: pickString(l, "deployment") ?? pickString(l, "deploymentname"),
    statefulset: pickString(l, "statefulset") ?? pickString(l, "statefulset_kube_statefulset"),
    daemonset: pickString(l, "daemonset") ?? pickString(l, "daemonset_kube_daemonset"),
    node: pickString(l, "node"),
    targetHost: pickString(l, "targetHost") ?? pickString(l, "target_host"),
    internalIp: pickString(l, "internal_ip") ?? pickString(l, "internalIp"),
  };
}

export type NodeRow = {
  id: number;
  kind: NodeKind;
  name: string;
  group: string | null;
  ip: string | null;
  hostname: string | null;
  cluster: string | null;
  namespace: string | null;
  ownerId: string | null;
};

// host hint 후보를 모두 모은다. 알람 종류에 따라 instance 가 ip/hostname 일 수도, k8s pod 의 worker node 일 수도 있고,
// targetHost / internal_ip / node 같은 별도 라벨로 진짜 호스트가 오기도 한다.
function hostHints(labels: AlertLabelView): string[] {
  const out: string[] = [];
  for (const v of [labels.instance, labels.node, labels.targetHost, labels.internalIp]) {
    if (v && v.length > 0) out.push(v);
  }
  return out;
}

// host: 모인 hint 각각을 node.ip / node.hostname 과 매칭.
//   - "10.0.0.21" 이 "10.0.0.215" 에 오탐 매칭되지 않도록 경계(":" / "." 끝 / 정확 일치) 우선.
function matchHost(node: NodeRow, labels: AlertLabelView): boolean {
  const hints = hostHints(labels);
  if (hints.length === 0) return false;
  const targets = [node.ip, node.hostname].filter((s): s is string => !!s);
  if (targets.length === 0) return false;
  return hints.some((h) =>
    targets.some((t) => {
      if (h === t) return true;
      if (h.startsWith(`${t}:`)) return true;
      if (h.startsWith(`${t}/`)) return true;
      if (h.endsWith(`/${t}`)) return true;
      // hint 가 ip 인 경우 정확 일치 아니면 매칭 거절 (오탐 방지)
      if (/^[\d.]+$/.test(h) || /^[\d.]+$/.test(t)) return false;
      return h.includes(t);
    }),
  );
}

function matchCluster(node: NodeRow, labels: AlertLabelView): boolean {
  return !!(node.cluster && labels.cluster && labels.cluster === node.cluster);
}

// 컨트롤러가 만든 Pod 의 이름에서 워크로드 이름을 역추론한다. 컨트롤러마다 패턴이 다르다:
//   - Deployment : "{name}-{rs_hash 8-10자}-{pod_hash 5자}"  (예: web-7d9f8b9c4-abc12)
//   - DaemonSet  : "{name}-{pod_hash 5자}"                    (예: node-exporter-abc12)
//   - StatefulSet: "{name}-{ordinal}"                         (예: db-0, db-1)
const DEPLOYMENT_POD_RE = /^(.+)-[a-z0-9]{8,10}-[a-z0-9]{5}$/;
const DAEMONSET_POD_RE = /^(.+)-[a-z0-9]{5}$/;
const STATEFULSET_POD_RE = /^(.+)-\d+$/;

// 하위호환을 위해 Deployment 전용 추론은 이름을 유지한다.
export function inferDeploymentFromPod(podName: string): string | null {
  const m = podName.match(DEPLOYMENT_POD_RE);
  return m ? m[1] : null;
}

function inferWorkloadFromPod(podName: string, kind: WorkloadKind): string | null {
  const re =
    kind === "deployment"
      ? DEPLOYMENT_POD_RE
      : kind === "daemonset"
        ? DAEMONSET_POD_RE
        : STATEFULSET_POD_RE;
  const m = podName.match(re);
  return m ? m[1] : null;
}

function workloadDirectLabel(
  labels: AlertLabelView,
  kind: WorkloadKind,
): string | undefined {
  switch (kind) {
    case "deployment":
      return labels.deployment;
    case "statefulset":
      return labels.statefulset;
    case "daemonset":
      return labels.daemonset;
  }
}

// 워크로드(Deployment/StatefulSet/DaemonSet) 매칭:
//   1) 해당 종류의 컨트롤러 라벨이 노드 이름과 일치하면 OK (직접 매칭)
//   2) labels.pod 가 있으면 종류별 패턴으로 이름 추론, 일치하면 OK
//   둘 다 ns/cluster 가 노드에 선언돼 있으면 추가 검증.
function matchWorkload(
  node: NodeRow,
  labels: AlertLabelView,
  kind: WorkloadKind,
): boolean {
  const candidates: string[] = [];
  const direct = workloadDirectLabel(labels, kind);
  if (direct) candidates.push(direct);
  if (labels.pod) {
    const inferred = inferWorkloadFromPod(labels.pod, kind);
    if (inferred) candidates.push(inferred);
  }
  if (!candidates.includes(node.name)) return false;
  if (node.namespace && labels.namespace && labels.namespace !== node.namespace) return false;
  if (node.cluster && labels.cluster && labels.cluster !== node.cluster) return false;
  return true;
}

export function matchAlertToNode(
  node: NodeRow,
  labels: AlertLabelView,
): boolean {
  switch (node.kind) {
    case "host":
      return matchHost(node, labels);
    case "cluster":
      return matchCluster(node, labels);
    case "deployment":
    case "statefulset":
    case "daemonset":
      return matchWorkload(node, labels, node.kind);
  }
}

function severityRank(sev: string): number {
  switch (sev.toLowerCase()) {
    case "critical":
      return 3;
    case "warning":
      return 2;
    case "info":
      return 1;
    default:
      return 1; // 알 수 없는 severity 는 info 로 본다.
  }
}

function severityFromRank(r: number): NodeSeverity {
  if (r >= 3) return "critical";
  if (r >= 2) return "warning";
  if (r >= 1) return "info";
  return "none";
}

// 메인 그리드용 — 모든 노드 + 각 노드의 활성 알람 요약을 한 번에 만든다.
//   activeAlerts : status != resolved 인 알람 (사용자가 봐야 하는 알람)
//   recentResolved: 우측 패널에서 보여줄 최근 해결 알람 5건
export type NodeMatchedAlert = {
  id: number;
  name: string;
  severity: string;
  status: AlertStatus;
  instance: string;
  koSummary: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type NodeView = NodeRow & {
  severity: NodeSeverity;
  activeCount: number;
  activeAlerts: NodeMatchedAlert[];
  recentResolved: NodeMatchedAlert[];
  // cluster 종류 노드에만 의미 — 접속정보(암호화 토큰)가 저장돼 "다시 불러오기" 가능한지,
  // 그리고 마지막 동기화 시각(ISO). 그 외 종류는 hasConn=false, lastSyncAt=null.
  hasConn: boolean;
  lastSyncAt: string | null;
};

const ACTIVE_STATUSES: AlertStatus[] = [
  "unseen",
  "regenerating",
  "in_progress",
  "done",
];

// ownerId 를 넘기면 그 사용자가 등록한 노드만 보이도록 필터링한다.
// 넘기지 않으면 전체 노드를 본다 (관리자 도구 / 내부 디버깅용).
export async function listNodesWithStatus(ownerId?: string): Promise<NodeView[]> {
  const [nodeRows, alertRows] = await Promise.all([
    // pod 종류는 더 이상 지원하지 않으므로 DB 에 남은 row 가 있어도 그리드에서 제외.
    prisma.node.findMany({
      where: { kind: { in: NODE_KINDS }, ...(ownerId ? { ownerId } : {}) },
      orderBy: [{ kind: "asc" }, { name: "asc" }],
    }),
    prisma.alert.findMany({
      select: {
        id: true,
        name: true,
        severity: true,
        status: true,
        instance: true,
        labels: true,
        koSummary: true,
        createdAt: true,
        updatedAt: true,
        ownerId: true,
      },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  // 노드별 매칭 결과를 누적 — 한 알람이 여러 노드(예: host + cluster) 에 동시에 매칭될 수도 있다.
  const labelCache = new Map<number, AlertLabelView>();
  for (const a of alertRows) {
    labelCache.set(a.id, extractLabels(a));
  }

  return nodeRows.map((n) => {
    const node: NodeRow = {
      id: n.id,
      kind: n.kind as NodeKind,
      name: n.name,
      group: n.group,
      ip: n.ip,
      hostname: n.hostname,
      cluster: n.cluster,
      namespace: n.namespace,
      ownerId: n.ownerId,
    };
    const matched: NodeMatchedAlert[] = [];
    for (const a of alertRows) {
      // 소유 계정이 박힌 알람은 그 계정의 그리드에만 노출 — 다른 계정 노드에 cluster/instance 가
      // 겹쳐도 제외한다 (인입 시 채워진 ownerId 가 권위). ownerId 미지정 호출(관리자/디버그)은 전체.
      if (ownerId && a.ownerId && a.ownerId !== ownerId) continue;
      const labels = labelCache.get(a.id)!;
      if (!matchAlertToNode(node, labels)) continue;
      matched.push({
        id: a.id,
        name: a.name,
        severity: a.severity,
        status: a.status as AlertStatus,
        instance: a.instance,
        koSummary: a.koSummary,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      });
    }
    const active = matched.filter((m) =>
      (ACTIVE_STATUSES as string[]).includes(m.status),
    );
    const resolved = matched
      .filter((m) => m.status === "resolved")
      .slice(0, 5);
    const maxRank = active.reduce(
      (acc, m) => Math.max(acc, severityRank(m.severity)),
      0,
    );
    const severity = active.length === 0 ? "none" : severityFromRank(maxRank);
    return {
      ...node,
      severity,
      activeCount: active.length,
      activeAlerts: active,
      recentResolved: resolved,
      hasConn: node.kind === "cluster" ? hasStoredConn(n.metadata) : false,
      lastSyncAt: node.kind === "cluster" ? getLastSyncAt(n.metadata) : null,
    };
  });
}

export const NODE_SEVERITY_COLOR: Record<NodeSeverity, string> = {
  critical: "#dc2626",
  warning: "#f59e0b",
  info: "#2563eb",
  none: "#16a34a",
};

export const NODE_SEVERITY_LABEL: Record<NodeSeverity, string> = {
  critical: "Critical",
  warning: "Warning",
  info: "Info",
  none: "Healthy",
};
