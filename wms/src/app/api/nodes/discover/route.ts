import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { discover, type K8sConfig } from "@/lib/k8s";

// POST /api/nodes/discover
// body: { apiUrl, token, ca?, insecure? } → 발견된 hosts/deployments 미리보기 반환 (DB 저장 X)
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
  const apiUrl = trim(b.apiUrl);
  const token = trim(b.token);
  const ca = trim(b.ca);
  const insecure = b.insecure === true;
  if (!apiUrl) {
    return NextResponse.json({ error: "apiUrl_required" }, { status: 400 });
  }
  if (!token) {
    return NextResponse.json({ error: "token_required" }, { status: 400 });
  }
  // http 면 TLS 자체가 없으니 CA/insecure 체크 생략. https 면 둘 중 하나는 필요.
  const isHttps = apiUrl.toLowerCase().startsWith("https://");
  if (isHttps && !ca && !insecure) {
    return NextResponse.json({ error: "ca_or_insecure_required" }, { status: 400 });
  }
  const cfg: K8sConfig = { apiUrl, token, ca: ca || undefined, insecure };

  try {
    const result = await discover(cfg);
    return NextResponse.json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "unknown_error";
    return NextResponse.json({ error: "discover_failed", detail: msg }, { status: 502 });
  }
}

function trim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
