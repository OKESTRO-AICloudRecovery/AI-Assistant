import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { verifyUserPassword } from "@/lib/password";
import { NODE_KINDS, type NodeKind } from "@/lib/nodes";

// POST /api/nodes/bulk-delete
// 여러 노드를 한 번에 삭제한다. 항상 본인(ownerId) 노드만 대상.
//
// body 의 선택자(아래) 중 주어진 것을 모두 AND 로 결합해 where 를 만든다:
//   ids      : number[]            특정 노드들
//   kind     : NodeKind            종류 (host/cluster/deployment/statefulset/daemonset)
//   cluster  : string | null       클러스터명 (null = 클러스터 미지정)   ← 키가 있을 때만 필터
//   group    : string | null       그룹명     (null = 그룹 미지정)       ← 키가 있을 때만 필터
//
// 안전장치: 선택자가 하나도 없으면 거부한다 (실수로 전체 삭제되는 것 방지).
// 예) 클러스터 통째 삭제 → { cluster: "company-k3s" }  (cluster 노드 + 그 소속 host/워크로드 모두)
//     그룹 통째 삭제     → { group: "k8s-dev" }  또는  { group: null }
//     카드 안 종류 전체  → { cluster: "company-k3s", kind: "deployment" }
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

  // 삭제 전 계정 비밀번호 재확인 (되돌릴 수 없는 작업).
  if (!(await verifyUserPassword(session.userId, b.password))) {
    return NextResponse.json({ error: "invalid_password" }, { status: 401 });
  }

  const where: {
    ownerId: string;
    id?: { in: number[] };
    kind?: NodeKind;
    cluster?: string | null;
    group?: string | null;
  } = { ownerId: session.userId };

  let hasSelector = false;

  if (Array.isArray(b.ids)) {
    const ids = b.ids.filter((v): v is number => Number.isInteger(v) && (v as number) > 0);
    if (ids.length === 0) {
      return NextResponse.json({ error: "empty_ids" }, { status: 400 });
    }
    where.id = { in: ids };
    hasSelector = true;
  }

  if (typeof b.kind === "string") {
    if (!(NODE_KINDS as string[]).includes(b.kind)) {
      return NextResponse.json({ error: "invalid_kind", allowed: NODE_KINDS }, { status: 400 });
    }
    where.kind = b.kind as NodeKind;
    hasSelector = true;
  }

  // cluster / group 은 null(미지정) 도 유효한 필터값이므로 "키 존재" 로 판단한다.
  if ("cluster" in b) {
    const v = b.cluster;
    if (v !== null && typeof v !== "string") {
      return NextResponse.json({ error: "invalid_cluster" }, { status: 400 });
    }
    where.cluster = v as string | null;
    hasSelector = true;
  }
  if ("group" in b) {
    const v = b.group;
    if (v !== null && typeof v !== "string") {
      return NextResponse.json({ error: "invalid_group" }, { status: 400 });
    }
    where.group = v as string | null;
    hasSelector = true;
  }

  if (!hasSelector) {
    // 선택자 없는 요청 = 전체 삭제가 될 수 있어 막는다.
    return NextResponse.json({ error: "no_selector" }, { status: 400 });
  }

  const result = await prisma.node.deleteMany({ where });
  return NextResponse.json({ deletedCount: result.count });
}
