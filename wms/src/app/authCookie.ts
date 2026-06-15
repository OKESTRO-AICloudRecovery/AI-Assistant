"use client";

// 인증 토큰을 쿠키에도 둔다 — localStorage 는 클라이언트만 볼 수 있어 하드 로드(새로고침) 시
// 미들웨어(proxy)와 서버 컴포넌트(getSession)가 토큰을 보지 못해 /login 으로 한 번 튕긴다.
// 쿠키에 같은 토큰을 두면 하드 로드 요청에 자동으로 실려 서버가 바로 인증 → /login 깜박임 제거.
// httpOnly 가 아니라 JS 로 다룬다(노출 수준은 기존 localStorage 와 동일). 토큰은 HMAC 서명+만료 검증됨.
export const AUTH_COOKIE = "wms_auth_token";

export function setAuthCookie(token: string) {
  if (typeof document === "undefined") return;
  // 세션 토큰 만료(24h)와 동일하게 둔다.
  document.cookie = `${AUTH_COOKIE}=${token}; path=/; max-age=86400; samesite=lax`;
}

export function clearAuthCookie() {
  if (typeof document === "undefined") return;
  document.cookie = `${AUTH_COOKIE}=; path=/; max-age=0; samesite=lax`;
}
