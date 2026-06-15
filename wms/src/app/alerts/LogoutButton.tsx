"use client";

import { useRouter } from "next/navigation";
import { clearAuthCookie } from "../authCookie";

const STORAGE_KEY = "wms_auth_token";

export default function LogoutButton() {
  const router = useRouter();

  function logout() {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(STORAGE_KEY);
      // 쿠키도 지워야 다음 하드 로드 때 proxy 가 폐기된 토큰으로 통과시키지 않는다.
      clearAuthCookie();
    }
    router.push("/login");
  }

  return (
    <button type="button" className="btn" onClick={logout}>
      로그아웃
    </button>
  );
}
