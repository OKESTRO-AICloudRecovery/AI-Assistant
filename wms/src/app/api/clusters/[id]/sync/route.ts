import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { discover } from "@/lib/k8s";
import {
  readK8sConfig,
  withLastSync,
  isSyncSource,
  SYNC_SOURCE_META,
} from "@/lib/clusterConn";

// POST /api/clusters/[id]/sync
// [id] = cluster 종류 Node 의 id. 그 노드 metadata 에 저장된 접속정보로 discover 를 다시 실행하고
// host/deployment 인벤토리를 upsert 한다.
//   - 새로 발견된 노드 → 생성
//   - 사라진 노드 중 자동 동기화(source=cluster-sync)로 만든 것 → 삭제 (수동 등록 노드는 보존)
//   - cluster 노드 metadata.lastSyncAt 갱신
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    return NextResponse.json({ error: "invalid_id" }, { status: 400 });
  }

  const clusterNode = await prisma.node.findFirst({
    where: { id: n, kind: "cluster", ownerId: session.userId },
  });
  if (!clusterNode) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const cfg = readK8sConfig(clusterNode.metadata);
  if (!cfg) {
    return NextResponse.json({ error: "no_stored_conn" }, { status: 400 });
  }
  const clusterName = clusterNode.cluster ?? clusterNode.name;

  let result;
  try {
    result = await discover(cfg);
  } catch (e) {
    const detail = e instanceof Error ? e.message : "unknown_error";
    return NextResponse.json({ error: "discover_failed", detail }, { status: 502 });
  }

  const created: { kind: string; name: string }[] = [];
  const removed: { kind: string; name: string }[] = [];

  // 발견된 키 집합 (사라진 노드 정리용)
  const seenHosts = new Set<string>();
  // 워크로드는 종류가 섞이므로 "kind/namespace/name" 으로 키를 만든다.
  const seenWorkloads = new Set<string>();
  const wlKey = (kind: string, namespace: string | null, name: string) =>
    `${kind}/${namespace ?? ""}/${name}`;

  // (1) host upsert
  for (const h of result.hosts) {
    const name = h.name.trim();
    if (!name) continue;
    seenHosts.add(name);
    const exists = await prisma.node.findFirst({
      where: { kind: "host", name, cluster: clusterName, ownerId: session.userId },
      select: { id: true },
    });
    if (exists) continue;
    await prisma.node.create({
      data: {
        kind: "host",
        name,
        group: clusterNode.group,
        ip: h.ip || null,
        hostname: h.hostname || name,
        cluster: clusterName,
        ownerId: session.userId,
        metadata: SYNC_SOURCE_META,
      },
    });
    created.push({ kind: "host", name });
  }

  // (2) 워크로드 upsert (Deployment / StatefulSet / DaemonSet)
  for (const w of result.workloads) {
    const name = w.name.trim();
    const namespace = w.namespace.trim() || null;
    if (!name) continue;
    seenWorkloads.add(wlKey(w.kind, namespace, name));
    const exists = await prisma.node.findFirst({
      where: {
        kind: w.kind,
        name,
        cluster: clusterName,
        namespace,
        ownerId: session.userId,
      },
      select: { id: true },
    });
    if (exists) continue;
    await prisma.node.create({
      data: {
        kind: w.kind,
        name,
        group: clusterNode.group,
        cluster: clusterName,
        namespace,
        ownerId: session.userId,
        metadata: SYNC_SOURCE_META,
      },
    });
    created.push({ kind: w.kind, name });
  }

  // (3) 사라진 노드 정리 — 이 클러스터 소속이면서 자동 동기화로 만든 것만 삭제한다.
  const existing = await prisma.node.findMany({
    where: {
      kind: { in: ["host", "deployment", "statefulset", "daemonset"] },
      cluster: clusterName,
      ownerId: session.userId,
    },
  });
  for (const e of existing) {
    if (!isSyncSource(e.metadata)) continue; // 수동 등록 노드는 보존
    const present =
      e.kind === "host"
        ? seenHosts.has(e.name)
        : seenWorkloads.has(wlKey(e.kind, e.namespace, e.name));
    if (present) continue;
    await prisma.node.delete({ where: { id: e.id } });
    removed.push({ kind: e.kind, name: e.name });
  }

  // (4) lastSyncAt 갱신
  await prisma.node.update({
    where: { id: clusterNode.id },
    data: { metadata: withLastSync(clusterNode.metadata) },
  });

  return NextResponse.json({
    createdCount: created.length,
    removedCount: removed.length,
    created,
    removed,
    hostCount: result.hosts.length,
    workloadCount: result.workloads.length,
  });
}
