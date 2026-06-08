"use client";

import { useEffect, useState } from "react";

// 라이트/다크 테마 토글.
// - 초기 데이터는 <html data-theme="..."> 에서 읽는다 (layout 의 inline script 가 hydration 전 세팅).
// - 변경 시 localStorage("wms_theme") 와 html data-theme 둘 다 갱신.
// - 기본값은 라이트 — 저장값이 없거나 'light' 이면 light.
const STORAGE_KEY = "wms_theme";

type Theme = "light" | "dark";

function readCurrentTheme(): Theme {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  return attr === "dark" ? "dark" : "light";
}

export default function ThemeToggle() {
  // SSR/CSR hydration mismatch 회피용 — 마운트 후에만 실제 테마를 표시.
  const [mounted, setMounted] = useState(false);
  const [theme, setTheme] = useState<Theme>("light");

  useEffect(() => {
    setTheme(readCurrentTheme());
    setMounted(true);
  }, []);

  const toggle = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (next === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // private mode 등에서 실패해도 그냥 무시
    }
  };

  // 아직 마운트 전이면 라이트 아이콘으로 일단 렌더 (서버 출력과 일치)
  const label = !mounted || theme === "light" ? "다크 모드" : "라이트 모드";
  const icon = !mounted || theme === "light" ? "🌙" : "☀️";

  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={toggle}
      aria-label={label}
      title={label}
    >
      <span className="theme-toggle__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="theme-toggle__label">{label}</span>
    </button>
  );
}
