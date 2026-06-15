import bcrypt from "bcryptjs";
import { prisma } from "./prisma";

// 세션 사용자의 계정 비밀번호가 맞는지 확인한다 (로그인과 동일하게 bcrypt 비교).
// 삭제처럼 되돌릴 수 없는 작업 직전 재확인용.
export async function verifyUserPassword(
  userId: string,
  password: unknown,
): Promise<boolean> {
  if (typeof password !== "string" || password.length === 0) return false;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { password: true },
  });
  if (!user) return false;
  return bcrypt.compare(password, user.password);
}
