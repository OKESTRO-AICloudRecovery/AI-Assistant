import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import type { NodeKind } from "@/lib/nodes";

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

  const hosts = Array.isArray(b.hosts) ? (b.hosts as RawHost[]) : [];
  const deployments = Array.isArray(b.deployments)
    ? (b.deployments as RawDep[])
    : [];

  const created: { kind: NodeKind; name: string }[] = [];
  const skipped: { kind: NodeKind; name: string; reason: string }[] = [];

  // (1) cluster 노드
  if (includeCluster) {
    const exists = await prisma.node.findFirst({
      where: {
        kind: "cluster",
        name: clusterName,
        cluster: clusterName,
        ownerId: session.userId,
      },
    });
    if (exists) {
      skipped.push({ kind: "cluster", name: clusterName, reason: "exists" });
    } else {
      await prisma.node.create({
        data: {
          kind: "cluster",
          name: clusterName,
          group,
          cluster: clusterName,
          ownerId: session.userId,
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
      },
    });
    created.push({ kind: "host", name });
  }

  // (3) deployment 노드
  for (const d of deployments) {
    const name = trim(d.name);
    const namespace = trim(d.namespace);
    if (!name) continue;
    const exists = await prisma.node.findFirst({
      where: {
        kind: "deployment",
        name,
        cluster: clusterName,
        namespace: namespace || null,
        ownerId: session.userId,
      },
    });
    if (exists) {
      skipped.push({ kind: "deployment", name, reason: "exists" });
      continue;
    }
    await prisma.node.create({
      data: {
        kind: "deployment",
        name,
        group,
        cluster: clusterName,
        namespace: namespace || null,
        ownerId: session.userId,
      },
    });
    created.push({ kind: "deployment", name });
  }

  return NextResponse.json({
    createdCount: created.length,
    skippedCount: skipped.length,
    created,
    skipped,
  });
}

type RawHost = { name?: unknown; ip?: unknown; hostname?: unknown };
type RawDep = { name?: unknown; namespace?: unknown };

function trim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
