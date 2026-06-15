import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { NODE_KINDS, type NodeKind } from "@/lib/nodes";

// 노드 목록 조회. 관리 페이지에서 사용. 인증 필수.
// 본인이 등록한 노드만 반환한다.
export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const nodes = await prisma.node.findMany({
    where: { ownerId: session.userId },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
  return NextResponse.json({ nodes });
}

// 노드 추가. body 의 kind / name 은 필수, 나머지는 kind 에 따라 선택.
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

  const kind = trimOrUndefined(b.kind);
  const name = trimOrUndefined(b.name);
  if (!kind || !(NODE_KINDS as string[]).includes(kind)) {
    return NextResponse.json(
      { error: "invalid_kind", allowed: NODE_KINDS },
      { status: 400 },
    );
  }
  if (!name) {
    return NextResponse.json({ error: "name_required" }, { status: 400 });
  }
  // 수동 등록 노드는 그룹별 보기로 묶이므로 그룹을 필수로 받는다.
  const group = trimOrUndefined(b.group);
  if (!group) {
    return NextResponse.json({ error: "group_required" }, { status: 400 });
  }

  const created = await prisma.node.create({
    data: {
      kind: kind as NodeKind,
      name,
      group,
      ip: trimOrUndefined(b.ip) ?? null,
      hostname: trimOrUndefined(b.hostname) ?? null,
      cluster: trimOrUndefined(b.cluster) ?? null,
      namespace: trimOrUndefined(b.namespace) ?? null,
      ownerId: session.userId,
    },
  });
  return NextResponse.json({ node: created }, { status: 201 });
}

function trimOrUndefined(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}
