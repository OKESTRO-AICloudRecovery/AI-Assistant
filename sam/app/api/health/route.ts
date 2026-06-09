import { NextResponse } from "next/server";
import { checkDbConnection } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const dbOk = await checkDbConnection();

  return NextResponse.json(
    {
      service: "sam",
      status: dbOk ? "ok" : "degraded",
      db: dbOk ? "ok" : "error",
      time: new Date().toISOString(),
    },
    {
      status: dbOk ? 200 : 503,
    },
  );
}
