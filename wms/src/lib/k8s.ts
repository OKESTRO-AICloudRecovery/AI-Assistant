// 클러스터 자동 가져오기 — 마스터 API 서버에 Bearer 인증으로 호출해
// nodes / deployments 목록만 끌어와 노드 후보로 변환한다.
//
// 의존성 추가 없이 node:https 만 사용 (undici dispatcher 캐스팅보다 깔끔).
// CA 는 사용자가 PEM 또는 base64 어느 쪽으로 붙여넣어도 받아준다.

import http from "node:http";
import https from "node:https";

export type K8sConfig = {
  apiUrl: string;       // https://10.0.x.x:6443
  token: string;        // ServiceAccount Bearer token
  ca?: string;          // PEM 또는 base64-encoded PEM
  insecure?: boolean;   // ca 없이 TLS 검증 건너뛰기 (사내망 한정 권장)
};

export type DiscoveredHost = {
  name: string;
  hostname: string;
  ip: string | null;
  roles: string[];      // "control-plane" / "worker"
};

// Deployment / StatefulSet / DaemonSet — 모두 Pod 를 관리하는 워크로드 컨트롤러로 같은 계층.
export type WorkloadKind = "deployment" | "statefulset" | "daemonset";

export type DiscoveredWorkload = {
  kind: WorkloadKind;
  name: string;
  namespace: string;
};

export type DiscoverResult = {
  hosts: DiscoveredHost[];
  workloads: DiscoveredWorkload[];
};

// 사용자가 kubeconfig 의 certificate-authority-data 를 그대로 (base64) 붙여넣은 경우도 받아준다.
function normalizeCa(ca: string): string {
  const trimmed = ca.trim();
  if (trimmed.startsWith("-----BEGIN")) return trimmed;
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    if (decoded.includes("-----BEGIN")) return decoded;
  } catch {
    // base64 decode 실패 — 원본 그대로 (어차피 TLS 단계에서 실패함)
  }
  return trimmed;
}

type K8sNodeItem = {
  metadata: { name: string; labels?: Record<string, string> };
  status?: { addresses?: { type: string; address: string }[] };
};
// Deployment / StatefulSet / DaemonSet 모두 metadata 모양이 같아 하나의 타입으로 본다.
type K8sWorkloadItem = {
  metadata: { name: string; namespace: string };
};
type K8sList<T> = { items: T[] };

async function k8sGet<T>(cfg: K8sConfig, path: string): Promise<T> {
  let url: URL;
  try {
    url = new URL(path, cfg.apiUrl);
  } catch {
    throw new Error("invalid_api_url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("api_url_must_be_http_or_https");
  }

  // http 면 평문, https 면 TLS — TLS 관련 옵션(ca, rejectUnauthorized) 은 https 일 때만 의미가 있다.
  const isHttps = url.protocol === "https:";
  const requester = isHttps ? https.request : http.request;
  const tlsOpts = isHttps
    ? { ca: cfg.ca ? normalizeCa(cfg.ca) : undefined, rejectUnauthorized: !cfg.insecure }
    : {};

  return new Promise<T>((resolve, reject) => {
    const req = requester(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/json",
        },
        ...tlsOpts,
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 500;
          if (status >= 400) {
            // k8s 가 보내는 에러 본문은 흔히 {kind:"Status", message:"..."} 형식
            let msg = body.slice(0, 300);
            try {
              const j = JSON.parse(body);
              if (j && typeof j.message === "string") msg = j.message;
            } catch {
              /* ignore */
            }
            reject(new Error(`k8s_${status}: ${msg}`));
            return;
          }
          try {
            resolve(JSON.parse(body) as T);
          } catch {
            reject(new Error("k8s_invalid_json"));
          }
        });
      },
    );
    req.on("error", (e) => reject(e));
    req.on("timeout", () => {
      req.destroy(new Error("k8s_timeout"));
    });
    req.end();
  });
}

function pickHostIp(addresses?: { type: string; address: string }[]): string | null {
  if (!addresses) return null;
  const internal = addresses.find((a) => a.type === "InternalIP");
  if (internal) return internal.address;
  const external = addresses.find((a) => a.type === "ExternalIP");
  return external ? external.address : null;
}

const CONTROL_PLANE_LABELS = [
  "node-role.kubernetes.io/control-plane",
  "node-role.kubernetes.io/master",
];

function pickRoles(labels?: Record<string, string>): string[] {
  if (labels) {
    for (const k of CONTROL_PLANE_LABELS) {
      if (k in labels) return ["control-plane"];
    }
  }
  return ["worker"];
}

// ── Pod 라이브 조회 (저장하지 않음) ──────────────────────────────
// 노드를 클릭했을 때 그 노드(spec.nodeName)에 떠 있는 Pod 만 가볍게 가져온다.
// resourceVersion=0 → etcd 대신 apiserver watch 캐시에서 응답해 부하가 적다 (약간 stale 허용).

export type PodInfo = {
  name: string;
  namespace: string;
  phase: string; // Running / Pending / Succeeded / Failed / Unknown
  ready: string; // "2/2"
  restarts: number;
  podIP: string | null;
  // 이 Pod 를 띄운 컨트롤러 — "Deployment/web", "StatefulSet/db", "DaemonSet/node-exporter" 등.
  owner: string | null;
  startedAt: string | null;
};

type K8sPodItem = {
  metadata: {
    name: string;
    namespace: string;
    ownerReferences?: { kind: string; name: string }[];
  };
  status?: {
    phase?: string;
    podIP?: string;
    startTime?: string;
    containerStatuses?: { ready: boolean; restartCount: number }[];
  };
};

// ownerReferences 로 "누가 이 Pod 를 띄웠나" 를 사람이 읽기 쉬운 문자열로.
// ReplicaSet 은 Deployment 가 만든 중간 객체라 한 단계 더 올려 Deployment 로 환원한다
// (rs 이름 "web-7d9f8b9c4" → "Deployment/web"). StatefulSet/DaemonSet 은 그대로 노출.
function podOwner(refs?: { kind: string; name: string }[]): string | null {
  if (!refs || refs.length === 0) return null;
  const r = refs[0];
  if (r.kind === "ReplicaSet") {
    const m = r.name.match(/^(.+)-[a-z0-9]+$/);
    return `Deployment/${m ? m[1] : r.name}`;
  }
  return `${r.kind}/${r.name}`;
}

function toPodInfo(p: K8sPodItem): PodInfo {
  const cs = p.status?.containerStatuses ?? [];
  const readyCount = cs.filter((c) => c.ready).length;
  const restarts = cs.reduce((acc, c) => acc + (c.restartCount ?? 0), 0);
  return {
    name: p.metadata.name,
    namespace: p.metadata.namespace,
    phase: p.status?.phase ?? "Unknown",
    ready: `${readyCount}/${cs.length}`,
    restarts,
    podIP: p.status?.podIP ?? null,
    owner: podOwner(p.metadata.ownerReferences),
    startedAt: p.status?.startTime ?? null,
  };
}

export async function listPodsOnNode(
  cfg: K8sConfig,
  nodeName: string,
): Promise<PodInfo[]> {
  const path =
    `/api/v1/pods?fieldSelector=spec.nodeName=${encodeURIComponent(nodeName)}` +
    `&resourceVersion=0`;
  const list = await k8sGet<K8sList<K8sPodItem>>(cfg, path);
  return list.items
    .map(toPodInfo)
    .sort((a, b) =>
      a.namespace === b.namespace
        ? a.name.localeCompare(b.name)
        : a.namespace.localeCompare(b.namespace),
    );
}

// StatefulSet/DaemonSet 은 기존 SA 가 권한(statefulsets/daemonsets)을 아직 안 가졌을 수 있다.
// 그 경우 403 으로 전체 discover 가 깨지지 않도록 soft-fail 해 빈 목록으로 둔다
// (권한을 추가하면 다음 호출부터 자동으로 보인다). nodes/deployments 는 기존대로 strict.
async function k8sGetSoft<T>(cfg: K8sConfig, path: string, empty: T): Promise<T> {
  try {
    return await k8sGet<T>(cfg, path);
  } catch {
    return empty;
  }
}

export async function discover(cfg: K8sConfig): Promise<DiscoverResult> {
  const empty: K8sList<K8sWorkloadItem> = { items: [] };
  const [nodes, deps, sts, ds] = await Promise.all([
    k8sGet<K8sList<K8sNodeItem>>(cfg, "/api/v1/nodes"),
    k8sGet<K8sList<K8sWorkloadItem>>(cfg, "/apis/apps/v1/deployments"),
    k8sGetSoft<K8sList<K8sWorkloadItem>>(cfg, "/apis/apps/v1/statefulsets", empty),
    k8sGetSoft<K8sList<K8sWorkloadItem>>(cfg, "/apis/apps/v1/daemonsets", empty),
  ]);
  const hosts: DiscoveredHost[] = nodes.items.map((n) => ({
    name: n.metadata.name,
    hostname: n.metadata.name,
    ip: pickHostIp(n.status?.addresses),
    roles: pickRoles(n.metadata.labels),
  }));
  const toWorkloads = (
    list: K8sList<K8sWorkloadItem>,
    kind: WorkloadKind,
  ): DiscoveredWorkload[] =>
    list.items.map((d) => ({
      kind,
      name: d.metadata.name,
      namespace: d.metadata.namespace,
    }));
  const workloads: DiscoveredWorkload[] = [
    ...toWorkloads(deps, "deployment"),
    ...toWorkloads(sts, "statefulset"),
    ...toWorkloads(ds, "daemonset"),
  ];
  return { hosts, workloads };
}
