"use client";

import { useState } from "react";
import { copyText } from "@/lib/clipboard";

// 한 줄 값을 보여주고 클릭 한 번으로 복사하는 작은 위젯. 가이드의 account 값 복사에 사용.
export default function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  async function onCopy() {
    // HTTP 접속(비 secure context)에서도 동작하도록 execCommand 폴백 포함 유틸 사용.
    if (await copyText(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  return (
    <div className="guide-copy">
      <code className="guide-copy__value">{value}</code>
      <button type="button" className="btn" onClick={onCopy}>
        {copied ? "복사됨 ✓" : "복사"}
      </button>
    </div>
  );
}
