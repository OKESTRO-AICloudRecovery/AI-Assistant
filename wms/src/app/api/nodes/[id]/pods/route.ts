import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { listPodsOnNode } from "@/lib/k8s";
import { readK8sConfig } from "@/lib/clusterConn";

// GET /api/nodes/[id]/pods
// [id] = host 종류 Node (k8s 워커 노드). 그 노드가 속한 클러스터의 저장된 접속정보로
// 해당 노드(spec.nodeName) 위 Pod 목록을 라이브로 조회한다 (저장하지 않음).
export async function GET(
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

  const node = await prisma.node.findFirst({
    where: { id: n, ownerId: session.userId },
  });
  if (!node) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (node.kind !== "host") {
    return NextResponse.json({ error: "not_a_host_node" }, { status: 400 });
  }
  if (!node.cluster) {
    return NextResponse.json({ error: "node_has_no_cluster" }, { status: 400 });
  }

  // 접속정보는 cluster 종류 노드 metadata 에 저장돼 있다.
  const clusterNode = await prisma.node.findFirst({
    where: { kind: "cluster", cluster: node.cluster, ownerId: session.userId },
  });
  const cfg = clusterNode ? readK8sConfig(clusterNode.metadata) : null;
  if (!cfg) {
    return NextResponse.json({ error: "no_stored_conn" }, { status: 400 });
  }

  try {
    const pods = await listPodsOnNode(cfg, node.name);
    return NextResponse.json({ pods });
  } catch (e) {
    const detail = e instanceof Error ? e.message : "unknown_error";
    return NextResponse.json({ error: "pods_failed", detail }, { status: 502 });
  }
}
