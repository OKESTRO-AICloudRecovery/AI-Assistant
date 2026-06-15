import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { mergeStoredConn, toConnPatch } from "@/lib/clusterConn";

// POST /api/clusters
// K8s discover 없이 "관측 대상"(cluster 종류 노드)을 직접 등록/갱신한다.
// docker compose 등 K8s 클러스터가 아닌 인프라도 Prometheus/Loki 만 등록할 수 있다.
//
// body: {
//   name: string;            // 대상 이름 = 알람 cluster 라벨 = MCP cluster 인자
//   group: string;           // 홈 그리드 묶음용 (고객사 단위로 묶을 때 유용)
//   k8s?:        { apiUrl, token, ca?, insecure? };   // 선택
//   prometheus?: { url, username?, password? };        // 선택
//   loki?:       { url, orgId?, username?, password? };// 선택
// }
// 같은 (kind=cluster, cluster=name) 노드가 있으면 conn 을 병합 갱신, 없으면 새로 만든다.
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

  const name = trim(b.name);
  if (!name) return NextResponse.json({ error: "name_required" }, { status: 400 });
  const group = trim(b.group);
  if (!group) return NextResponse.json({ error: "group_required" }, { status: 400 });

  const patch = toConnPatch(b);

  const exists = await prisma.node.findFirst({
    where: { kind: "cluster", cluster: name, ownerId: session.userId },
  });

  if (exists) {
    const updated = await prisma.node.update({
      where: { id: exists.id },
      data: { metadata: mergeStoredConn(exists.metadata, patch) },
    });
    return NextResponse.json({ node: { id: updated.id, name: updated.name }, updated: true });
  }

  const created = await prisma.node.create({
    data: {
      kind: "cluster",
      name,
      group,
      cluster: name,
      ownerId: session.userId,
      metadata: mergeStoredConn(null, patch),
    },
  });
  return NextResponse.json(
    { node: { id: created.id, name: created.name }, updated: false },
    { status: 201 },
  );
}

function trim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
