"use client";

import { useState } from "react";

// 원본 데이터 박스 — 글씨 클릭(<summary>) 대신 명확한 버튼을 누르면 본문이 펼쳐진다.
// 내용은 자식이 세로로 쌓이도록 부모에서 raw-list 클래스를 잡아준다.
export default function RawDataButton({
  hint,
  children,
}: {
  hint?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="box raw-box">
      <button
        type="button"
        className="btn raw-box__toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`raw-box__caret${open ? " is-open" : ""}`} aria-hidden>
          ▸
        </span>
        원본 데이터 {open ? "숨기기" : "보기"}
        {hint && <span className="raw-box__hint">{hint}</span>}
      </button>
      {open && <div className="raw-list">{children}</div>}
    </div>
  );
}
