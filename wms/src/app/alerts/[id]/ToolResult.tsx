"use client";

import { useState } from "react";

// ReAct 도구 호출의 긴 텍스트(결과 / 추론)를 접었다 펴는 뷰.
// - variant "mono": 도구 결과(JSON·로그) — 고정폭 <pre>, 가로 스크롤.
// - variant "prose": AI 추론(선택 이유 / 결과 해석) — 자동 줄바꿈되는 문단.
// 길면 기본은 앞부분만 접어 두고 "전체 보기" 토글로 펼친다. 짧으면 토글 없이 전체 표시.
const PREVIEW_LIMIT = 500;

export default function ToolResult({
  text,
  variant = "mono",
  expandLabel = "전체 결과 보기",
}: {
  text: string;
  variant?: "mono" | "prose";
  expandLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const isLong = text.length > PREVIEW_LIMIT;
  const shown = open || !isLong ? text : text.slice(0, PREVIEW_LIMIT) + " …";

  return (
    <div className="tool-result">
      {variant === "prose" ? (
        <p className="tool-result__prose">{shown}</p>
      ) : (
        <pre>{shown}</pre>
      )}
      {isLong && (
        <button
          type="button"
          className="tool-result__toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "접기" : `${expandLabel} (${text.length.toLocaleString()}자)`}
        </button>
      )}
    </div>
  );
}
