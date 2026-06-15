import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { setSession } from "@/lib/session";

export async function POST(req: NextRequest) {
  const body = await req.json();
  const id = String(body.id ?? "").trim();
  const password = String(body.password ?? "");

  if (!id || !password) {
    return NextResponse.json({ error: "required" }, { status: 400 });
  }

  // 로그인은 사람이 입력하는 loginId 로 조회한다. user.id 는 ULID(세션 sub·소유권 키).
  const user = await prisma.user.findUnique({ where: { loginId: id } });
  if (!user || !(await bcrypt.compare(password, user.password))) {
    return NextResponse.json({ error: "invalid" }, { status: 401 });
  }

  const token = await setSession(user.id, user.name);
  return NextResponse.json({ token, userName: user.name });
}
