import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { mergeStoredConn, toConnPatch } from "@/lib/clusterConn";

// PUT /api/clusters/[id]/conn
// [id] = cluster 종류 Node 의 id. 그 노드의 접속정보(conn)를 편집한다.
// 시크릿(token/password)은 새 평문이 올 때만 교체되고, 비워두면 기존 값을 유지한다.
// backend 를 null 로 보내면 그 backend 를 제거한다.
//
// body: { k8s?, prometheus?, loki? }  (각각 평문 또는 null)
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    return NextResponse.json({ error: "invalid_id" }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }

  const clusterNode = await prisma.node.findFirst({
    where: { id: n, kind: "cluster", ownerId: session.userId },
  });
  if (!clusterNode) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const patch = toConnPatch(body as Record<string, unknown>);
  const updated = await prisma.node.update({
    where: { id: clusterNode.id },
    data: { metadata: mergeStoredConn(clusterNode.metadata, patch) },
  });

  return NextResponse.json({ node: { id: updated.id, name: updated.name }, updated: true });
}
