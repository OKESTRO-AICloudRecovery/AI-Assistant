import { NextResponse } from "next/server";
import { clearSession } from "@/lib/session";

// 원본: GET /logout → session()->flush() → redirect('login.form')
export async function GET(req: Request) {
  await clearSession();
  return NextResponse.redirect(new URL("/login", req.url));
}
