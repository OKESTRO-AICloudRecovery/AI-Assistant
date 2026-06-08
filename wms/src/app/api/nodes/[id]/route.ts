import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";

// 단건 부분 수정. 현재는 그룹 이름만 받는다.
// body: { group?: string | null }  — null/빈 문자열이면 그룹을 비운다 ("(그룹 설정 안함)").
export async function PATCH(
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
  const b = body as Record<string, unknown>;

  // group 만 옵셔널 — 다른 필드는 (지금은) 변경 불가.
  if (!("group" in b)) {
    return NextResponse.json({ error: "no_changes" }, { status: 400 });
  }
  const raw = b.group;
  const groupValue =
    raw === null
      ? null
      : typeof raw === "string"
        ? raw.trim().length > 0
          ? raw.trim()
          : null
        : undefined;
  if (groupValue === undefined) {
    return NextResponse.json({ error: "invalid_group" }, { status: 400 });
  }

  // 본인 노드인지 확인 후 업데이트.
  const target = await prisma.node.findFirst({
    where: { id: n, ownerId: session.userId },
    select: { id: true },
  });
  if (!target) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const updated = await prisma.node.update({
    where: { id: n },
    data: { group: groupValue },
  });
  return NextResponse.json({ node: updated });
}

// 단건 삭제. 관리 페이지의 "삭제" 버튼에서 호출.
export async function DELETE(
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

  // 본인이 등록한 노드만 삭제할 수 있도록 ownerId 도 함께 매칭.
  // 다른 사용자의 노드를 지우려 하면 not_found 와 동일하게 응답한다 (존재 자체를 노출하지 않음).
  const target = await prisma.node.findFirst({
    where: { id: n, ownerId: session.userId },
    select: { id: true },
  });
  if (!target) {
    return NextResponse.json({ deleted: false, reason: "not_found" });
  }
  try {
    await prisma.node.delete({ where: { id: n } });
  } catch (e) {
    if ((e as { code?: string })?.code === "P2025") {
      return NextResponse.json({ deleted: false, reason: "not_found" });
    }
    throw e;
  }
  return NextResponse.json({ deleted: true });
}
