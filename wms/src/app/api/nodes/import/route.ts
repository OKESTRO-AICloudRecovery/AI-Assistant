import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { isWorkloadKind, type NodeKind, type WorkloadKind } from "@/lib/nodes";
import { withStoredConn, SYNC_SOURCE_META } from "@/lib/clusterConn";

// POST /api/nodes/import
// body: {
//   clusterName: string;           // 클러스터 식별자 (alert 의 cluster 라벨과 일치해야 매칭됨)
//   group?: string;                // 카드 묶음용 라벨
//   includeCluster?: boolean;      // cluster 종류 노드 1개도 같이 등록할지
//   hosts:       { name, ip, hostname }[];
//   deployments: { name, namespace }[];
// }
//
// 동일한 (kind, name, cluster?, namespace?) 조합이 이미 있으면 건너뛴다 (skipped).
// 그 외에는 새로 만든다 (created). 응답에 created/skipped 개수와 상세 목록을 함께 반환.
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;

  const clusterName = trim(b.clusterName);
  if (!clusterName) {
    return NextResponse.json({ error: "clusterName_required" }, { status: 400 });
  }
  const group = trim(b.group) || null;
  const includeCluster = b.includeCluster !== false; // 기본 true

  // 접속정보 저장(암호화) — 홈에서 "다시 불러오기" 를 쓰려면 필요. saveConn 이 true 이고
  // conn(apiUrl/token) 이 함께 오면 cluster 노드 metadata 에 암호화해 보관한다.
  const saveConn = b.saveConn === true;
  const connRaw = (b.conn ?? null) as RawConn | null;
  const conn =
    saveConn && connRaw && trim(connRaw.apiUrl) && trim(connRaw.token)
      ? {
          apiUrl: trim(connRaw.apiUrl),
          token: trim(connRaw.token),
          ca: trim(connRaw.ca) || undefined,
          insecure: connRaw.insecure === true,
          // 고객사별 Prometheus/Loki (선택) — url 이 있을 때만 저장된다.
          prometheus: trim(connRaw.prometheus?.url)
            ? {
                url: trim(connRaw.prometheus?.url),
                username: trim(connRaw.prometheus?.username) || undefined,
                password: trim(connRaw.prometheus?.password) || undefined,
              }
            : undefined,
          loki: trim(connRaw.loki?.url)
            ? {
                url: trim(connRaw.loki?.url),
                orgId: trim(connRaw.loki?.orgId) || undefined,
                username: trim(connRaw.loki?.username) || undefined,
                password: trim(connRaw.loki?.password) || undefined,
              }
            : undefined,
        }
      : null;

  const hosts = Array.isArray(b.hosts) ? (b.hosts as RawHost[]) : [];
  const workloads = Array.isArray(b.workloads)
    ? (b.workloads as RawWorkload[])
    : [];

  const created: { kind: NodeKind; name: string }[] = [];
  const skipped: { kind: NodeKind; name: string; reason: string }[] = [];

  // (1) cluster 노드
  // includeCluster 가 false 라도 접속정보를 저장하려면 cluster 노드가 있어야 하므로,
  // conn 이 주어지면 cluster 노드는 보장한다.
  if (includeCluster || conn) {
    const exists = await prisma.node.findFirst({
      where: {
        kind: "cluster",
        name: clusterName,
        cluster: clusterName,
        ownerId: session.userId,
      },
    });
    if (exists) {
      // 이미 있으면 새로 만들진 않되, 접속정보가 오면 metadata 만 갱신한다 (재저장 허용).
      if (conn) {
        await prisma.node.update({
          where: { id: exists.id },
          data: { metadata: withStoredConn(conn, exists.metadata) },
        });
      }
      skipped.push({ kind: "cluster", name: clusterName, reason: "exists" });
    } else {
      await prisma.node.create({
        data: {
          kind: "cluster",
          name: clusterName,
          group,
          cluster: clusterName,
          ownerId: session.userId,
          metadata: conn ? withStoredConn(conn, null) : null,
        },
      });
      created.push({ kind: "cluster", name: clusterName });
    }
  }

  // (2) host 노드 — k8s 워커 노드를 host 종류로 등록 (instance/node 라벨이 보통 노드명)
  // host 노드 매칭 자체는 cluster 필드를 보지 않지만, "어느 클러스터 소속인지" 메타로 채워둔다.
  // 동일 호스트 이름이 다른 클러스터에도 있을 수 있어 중복 체크 키에도 cluster 를 포함.
  for (const h of hosts) {
    const name = trim(h.name);
    if (!name) continue;
    const exists = await prisma.node.findFirst({
      where: {
        kind: "host",
        name,
        cluster: clusterName,
        ownerId: session.userId,
      },
    });
    if (exists) {
      skipped.push({ kind: "host", name, reason: "exists" });
      continue;
    }
    await prisma.node.create({
      data: {
        kind: "host",
        name,
        group,
        ip: trim(h.ip) || null,
        hostname: trim(h.hostname) || name,
        cluster: clusterName,
        ownerId: session.userId,
        metadata: SYNC_SOURCE_META,
      },
    });
    created.push({ kind: "host", name });
  }

  // (3) 워크로드 노드 (Deployment / StatefulSet / DaemonSet)
  for (const w of workloads) {
    const name = trim(w.name);
    const namespace = trim(w.namespace);
    // kind 가 알 수 없는 값이면 deployment 로 안전하게 떨어뜨린다 (구버전 클라이언트 호환).
    const kind: WorkloadKind = isWorkloadKind(trim(w.kind)) ? (trim(w.kind) as WorkloadKind) : "deployment";
    if (!name) continue;
    const exists = await prisma.node.findFirst({
      where: {
        kind,
        name,
        cluster: clusterName,
        namespace: namespace || null,
        ownerId: session.userId,
      },
    });
    if (exists) {
      skipped.push({ kind, name, reason: "exists" });
      continue;
    }
    await prisma.node.create({
      data: {
        kind,
        name,
        group,
        cluster: clusterName,
        namespace: namespace || null,
        ownerId: session.userId,
        metadata: SYNC_SOURCE_META,
      },
    });
    created.push({ kind, name });
  }

  return NextResponse.json({
    createdCount: created.length,
    skippedCount: skipped.length,
    created,
    skipped,
  });
}

type RawHost = { name?: unknown; ip?: unknown; hostname?: unknown };
type RawWorkload = { kind?: unknown; name?: unknown; namespace?: unknown };
type RawConn = {
  apiUrl?: unknown;
  token?: unknown;
  ca?: unknown;
  insecure?: unknown;
  prometheus?: { url?: unknown; username?: unknown; password?: unknown };
  loki?: { url?: unknown; orgId?: unknown; username?: unknown; password?: unknown };
};

function trim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
