import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";
import AuthProvider from "./AuthProvider";
import AppShell from "./AppShell";
import Sidebar from "./Sidebar";

export const metadata: Metadata = {
  title: "알람 페이지",
  description: "WMS — Web Monitoring Service",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko" suppressHydrationWarning>
      <body>
        {/* FOUC 방지 — 저장된 테마(localStorage('wms_theme'))를 html.data-theme 에 반영.
            beforeInteractive 로 head 에 동기 주입되어 Next.js 모듈/하이드레이션보다 먼저 실행. */}
        <Script src="/theme-init.js" strategy="beforeInteractive" />
        <AuthProvider />
        <AppShell sidebar={<Sidebar />}>{children}</AppShell>
      </body>
    </html>
  );
}
