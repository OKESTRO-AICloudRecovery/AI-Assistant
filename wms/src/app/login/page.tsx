"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { setAuthCookie } from "../authCookie";

const STORAGE_KEY = "wms_auth_token";

type LoginError = "required" | "invalid" | null;

// next 파라미터는 외부 URL 로의 오픈 리다이렉트를 막기 위해 "내부 절대경로" 만 허용한다.
function safeNext(v: string | null): string | null {
  if (!v) return null;
  // "/path" 형태만 허용. "//host" (protocol-relative) 나 절대 URL 은 거부.
  if (!v.startsWith("/") || v.startsWith("//")) return null;
  return v;
}

export default function LoginPage() {
  const router = useRouter();
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<LoginError>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const existing = window.localStorage.getItem(STORAGE_KEY);
    if (existing) {
      // 기존 사용자(쿠키 도입 전 로그인) 마이그레이션 — 쿠키가 없을 수 있으니 다시 심어
      // 다음 하드 로드부터 proxy 를 바로 통과하게 한다.
      setAuthCookie(existing);
      // 새로고침으로 proxy 가 여기로 보낸 경우: 토큰이 있으니 원래 페이지(next)로 되돌린다.
      // 클라이언트 네비게이션(router.replace)이라 patch 된 fetch 가 토큰 헤더를 실어 proxy 를 통과한다.
      const next = safeNext(new URLSearchParams(window.location.search).get("next"));
      router.replace(next ?? "/");
    }
  }, [router]);

  // 로그인 직후에는 router.replace 만으로는 RSC 캐시/라우터 상태가
  // 새 토큰을 못 잡는 경우가 있어, 브라우저 네비게이션으로 강제 진입한다.
  // (refresh 했을 때와 동일한 경로: proxy → /login → useEffect → /alerts)

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setBusy(true);

    if (!id.trim() || !password) {
      setError("required");
      setBusy(false);
      return;
    }

    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: id.trim(), password }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setError(body.error === "invalid" ? "invalid" : "required");
      setBusy(false);
      return;
    }

    const data = await res.json();
    if (!data.token) {
      setError("invalid");
      setBusy(false);
      return;
    }

    window.localStorage.setItem(STORAGE_KEY, data.token);
    // 새로고침(하드 로드) 시 proxy/getSession 이 헤더 없이도 인증하도록 쿠키에도 둔다.
    setAuthCookie(data.token);
    window.location.replace("/");
  }

  const errorMessage =
    error === "invalid"
      ? "아이디 또는 비밀번호가 올바르지 않습니다."
      : error === "required"
        ? "아이디와 비밀번호를 모두 입력해 주세요."
        : null;

  return (
    <div className="wms-login-page">
      <h1>로그인 페이지</h1>

      <form onSubmit={onSubmit}>
        <div className="field-row">
          <label htmlFor="id">아이디</label>
          <input
            type="text"
            id="id"
            name="id"
            value={id}
            onChange={(event) => setId(event.target.value)}
            placeholder="아이디"
          />
        </div>

        <div className="field-row">
          <label htmlFor="password">비밀번호</label>
          <input
            type="password"
            id="password"
            name="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="비밀번호"
          />
        </div>

        <button type="submit" disabled={busy}>
          {busy ? "로그인 중..." : "로그인"}
        </button>

        {errorMessage && <div className="error">{errorMessage}</div>}
      </form>
    </div>
  );
}
