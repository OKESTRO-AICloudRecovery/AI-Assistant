"use client";

import { useEffect } from "react";

const STORAGE_KEY = "wms_auth_token";

function patchFetch() {
  const originalFetch = window.fetch.bind(window);

  const patchedFetch = async (
    input: RequestInfo,
    init?: RequestInit,
  ): Promise<Response> => {
    const token = window.localStorage.getItem(STORAGE_KEY);
    const headers = new Headers(init?.headers);
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    return originalFetch(input, { ...init, headers });
  };

  (patchedFetch as any).__wmsAuthPatched = true;
  window.fetch = patchedFetch as typeof window.fetch;
}

export default function AuthProvider() {
  useEffect(() => {
    if (typeof window === "undefined") return;
    if ((window.fetch as any).__wmsAuthPatched) return;
    patchFetch();
  }, []);

  return null;
}
