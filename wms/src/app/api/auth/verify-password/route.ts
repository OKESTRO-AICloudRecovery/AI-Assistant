import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { verifyUserPassword } from "@/lib/password";

// POST /api/auth/verify-password  body: { password }
// 비밀번호 입력 모달이 "진행하기" 전에 인라인으로 검증할 때 사용.
// (실제 삭제 엔드포인트도 password 를 다시 검증하므로 이건 UX 용 사전 확인.)
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const password = (body as { password?: unknown } | null)?.password;

  const ok = await verifyUserPassword(session.userId, password);
  if (!ok) {
    return NextResponse.json({ error: "invalid_password" }, { status: 401 });
  }
  return NextResponse.json({ ok: true });
}
