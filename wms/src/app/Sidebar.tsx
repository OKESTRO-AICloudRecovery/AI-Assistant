"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import LogoutButton from "./alerts/LogoutButton";
import ThemeToggle from "./ThemeToggle";

// 좌측 고정 네비게이션. AppShell 이 /login 에서는 렌더하지 않는다.
// 사용자명은 localStorage 의 토큰 payload 에서 직접 디코드한다 —
// 루트 레이아웃의 getSession() 은 클라이언트 네비게이션 사이에서 재실행되지 않으므로
// 서버에서 prop 으로 받기보다 클라이언트에서 매번 읽는 편이 안전하다.
const STORAGE_KEY = "wms_auth_token";

export default function Sidebar() {
  const pathname = usePathname();
  const [userName, setUserName] = useState<string>("");

  useEffect(() => {
    setUserName(readUserName());
  }, [pathname]);

  return (
    <aside className="sidebar">
      <div className="sidebar__brand">WMS</div>
      <nav className="sidebar__nav">
        <NavItem href="/" label="홈" hint="노드 상태" pathname={pathname} exact />
        <NavItem href="/alerts" label="대시보드" hint="알람 통계" pathname={pathname} />
        <NavItem href="/nodes" label="노드 관리" hint="등록/삭제" pathname={pathname} />
        <NavItem href="/guide" label="연동 가이드" hint="external_labels" pathname={pathname} />
      </nav>
      <div className="sidebar__footer">
        {userName && <div className="sidebar__user">{userName}</div>}
        <ThemeToggle />
        <LogoutButton />
      </div>
    </aside>
  );
}

function NavItem({
  href,
  label,
  hint,
  pathname,
  exact,
}: {
  href: string;
  label: string;
  hint?: string;
  pathname: string | null;
  exact?: boolean;
}) {
  const current = pathname ?? "";
  const active = exact ? current === href : current === href || current.startsWith(`${href}/`);
  return (
    <Link
      href={href}
      className={`sidebar__link${active ? " sidebar__link--active" : ""}`}
    >
      <span className="sidebar__link-label">{label}</span>
      {hint && <span className="sidebar__link-hint">{hint}</span>}
    </Link>
  );
}

// 토큰 페이로드(JSON) 의 name 필드를 안전하게 꺼낸다. 형식이 깨졌으면 빈 문자열.
function readUserName(): string {
  if (typeof window === "undefined") return "";
  const raw = window.localStorage.getItem(STORAGE_KEY);
  if (!raw) return "";
  const [payloadB64] = raw.split(".");
  if (!payloadB64) return "";
  try {
    const padded = payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4);
    const bin = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
    // atob 결과는 latin-1 바이트열 — 한글이 깨지지 않도록 UTF-8 로 다시 디코드.
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const json = new TextDecoder("utf-8").decode(bytes);
    const obj = JSON.parse(json) as Record<string, unknown>;
    return typeof obj.name === "string" ? obj.name : "";
  } catch {
    return "";
  }
}
