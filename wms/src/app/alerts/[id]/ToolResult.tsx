"use client";

import { useState } from "react";

// ReAct 도구 호출의 긴 텍스트(결과 / 추론)를 접었다 펴는 뷰.
// - variant "mono": 도구 결과(JSON·로그) — 고정폭 <pre>.
// - variant "prose": AI 추론(선택 이유 / 결과 해석) — 자동 줄바꿈 문단.
// 길면 기본은 앞부분(몇 줄)만 접어 두고 토글로 펼친다. 안쪽 스크롤을 두지 않아
// 모달에는 스크롤바가 하나만 생긴다(펼치면 모달 전체가 늘어나며 스크롤).
const PREVIEW_LINES = 6;
const PREVIEW_CHARS = 300;

export default function ToolResult({
  text,
  variant = "mono",
  expandLabel = "전체 보기",
}: {
  text: string;
  variant?: "mono" | "prose";
  expandLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const lines = text.split("\n");
  const isLong = lines.length > PREVIEW_LINES || text.length > PREVIEW_CHARS;

  const preview = (() => {
    if (lines.length > PREVIEW_LINES) return lines.slice(0, PREVIEW_LINES).join("\n") + "\n…";
    if (text.length > PREVIEW_CHARS) return text.slice(0, PREVIEW_CHARS).trimEnd() + " …";
    return text;
  })();
  const shown = open || !isLong ? text : preview;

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
          {open
            ? "접기"
            : variant === "mono"
            ? `${expandLabel} (${lines.length}줄)`
            : expandLabel}
        </button>
      )}
    </div>
  );
}
