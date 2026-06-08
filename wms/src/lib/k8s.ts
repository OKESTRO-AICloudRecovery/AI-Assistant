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

export type DiscoveredDeployment = {
  name: string;
  namespace: string;
};

export type DiscoverResult = {
  hosts: DiscoveredHost[];
  deployments: DiscoveredDeployment[];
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
type K8sDeploymentItem = {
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

export async function discover(cfg: K8sConfig): Promise<DiscoverResult> {
  const [nodes, deps] = await Promise.all([
    k8sGet<K8sList<K8sNodeItem>>(cfg, "/api/v1/nodes"),
    k8sGet<K8sList<K8sDeploymentItem>>(cfg, "/apis/apps/v1/deployments"),
  ]);
  const hosts: DiscoveredHost[] = nodes.items.map((n) => ({
    name: n.metadata.name,
    hostname: n.metadata.name,
    ip: pickHostIp(n.status?.addresses),
    roles: pickRoles(n.metadata.labels),
  }));
  const deployments: DiscoveredDeployment[] = deps.items.map((d) => ({
    name: d.metadata.name,
    namespace: d.metadata.namespace,
  }));
  return { hosts, deployments };
}
