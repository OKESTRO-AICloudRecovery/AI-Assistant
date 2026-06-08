"use client";

import { useRouter } from "next/navigation";

const STORAGE_KEY = "wms_auth_token";

export default function LogoutButton() {
  const router = useRouter();

  function logout() {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(STORAGE_KEY);
    }
    router.push("/login");
  }

  return (
    <button type="button" className="btn" onClick={logout}>
      로그아웃
    </button>
  );
}
