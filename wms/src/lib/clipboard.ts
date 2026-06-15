// 클립보드 복사 (브라우저 전용).
//
// navigator.clipboard 는 "secure context"(HTTPS 또는 localhost)에서만 동작한다.
// WMS 를 http://<IP>:3000 처럼 평문 HTTP 로 접속하면 navigator.clipboard 가 undefined 거나
// 권한 거부되어 복사가 조용히 실패한다. 그 경우 구식 execCommand("copy") 로 폴백한다.
export async function copyText(text: string): Promise<boolean> {
  // 1순위: 표준 Clipboard API (secure context)
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 폴백으로 진행
    }
  }
  // 폴백: 화면 밖 textarea 를 선택해 execCommand("copy")
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
