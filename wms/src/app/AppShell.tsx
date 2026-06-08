"use client";

import { usePathname } from "next/navigation";

// 사이드바 + 본문 2컬럼 레이아웃. /login 에서만 사이드바를 숨긴다.
// Sidebar 는 서버 컴포넌트로 만들어 RootLayout 에서 prop 으로 주입 — userName 같은 세션 정보 표시용.
export default function AppShell({
  sidebar,
  children,
}: {
  sidebar: React.ReactNode;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  // /login (그리고 /logout) 같은 인증 외 페이지에서는 사이드바를 숨긴다.
  const hideShell = pathname === "/login" || pathname === "/logout";

  if (hideShell) {
    return <>{children}</>;
  }

  return (
    <div className="app-shell">
      {sidebar}
      <main className="app-shell__main">{children}</main>
    </div>
  );
}
