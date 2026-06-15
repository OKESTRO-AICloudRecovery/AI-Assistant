"use client";

import { useCallback, useState } from "react";

// 되돌릴 수 없는 작업(삭제 등) 직전에 계정 비밀번호를 한 번 더 확인하는 모달 게이트.
//
// 사용법:
//   const { requestPassword, element } = usePasswordGate();
//   ...
//   const pw = await requestPassword("정말 삭제할까요?");
//   if (pw == null) return;            // 사용자가 취소
//   fetch(..., { body: JSON.stringify({ ...payload, password: pw }) });
//   ...
//   return ( <>{element}{/* 페이지 내용 */}</> );
//
// requestPassword 는 모달을 띄우고, 입력값을 /api/auth/verify-password 로 인라인 검증한 뒤
// 통과하면 비밀번호 문자열로, 취소하면 null 로 resolve 된다. (삭제 API 도 서버에서 재검증한다.)
export function usePasswordGate() {
  const [state, setState] = useState<{
    title: string;
    resolve: (value: string | null) => void;
  } | null>(null);

  const requestPassword = useCallback((title: string) => {
    return new Promise<string | null>((resolve) => {
      setState({ title, resolve });
    });
  }, []);

  const element = state ? (
    <PasswordDialog
      title={state.title}
      onResolve={(value) => {
        state.resolve(value);
        setState(null);
      }}
    />
  ) : null;

  return { requestPassword, element };
}

function PasswordDialog({
  title,
  onResolve,
}: {
  title: string;
  onResolve: (value: string | null) => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!password) {
      setError("비밀번호를 입력하세요.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/verify-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        setError(
          res.status === 401
            ? "비밀번호가 일치하지 않습니다."
            : `확인 실패 (${res.status})`,
        );
        setBusy(false);
        return;
      }
      onResolve(password);
    } catch {
      setError("확인 중 오류가 발생했습니다.");
      setBusy(false);
    }
  }

  return (
    <div
      className="pw-overlay"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => {
        // 바깥 영역 클릭 시 취소
        if (e.target === e.currentTarget && !busy) onResolve(null);
      }}
    >
      <form className="pw-dialog" onSubmit={onSubmit}>
        <h3 className="pw-dialog__title">{title}</h3>
        <p className="pw-dialog__desc">계속하려면 계정 비밀번호를 입력하세요.</p>
        <input
          type="password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="pw-dialog__input"
          placeholder="비밀번호"
          autoComplete="current-password"
        />
        {error && <div className="error">{error}</div>}
        <div className="pw-dialog__actions">
          <button
            type="button"
            className="btn"
            onClick={() => onResolve(null)}
            disabled={busy}
          >
            취소
          </button>
          <button type="submit" className="btn btn--danger" disabled={busy}>
            {busy ? "확인 중…" : "확인"}
          </button>
        </div>
      </form>
    </div>
  );
}
