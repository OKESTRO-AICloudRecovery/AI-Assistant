"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// 원본 alerts/index.blade.php 의 setInterval(reload, 5000) 자리.
// 풀 페이지 reload 는 proxy → /login → /alerts 리다이렉트 댄스를 매번 거쳐
// 깜빡임을 유발하므로, RSC payload 만 다시 가져오는 router.refresh() 로 갈음한다.
// router.refresh() 는 patched window.fetch 를 타기 때문에 Authorization 헤더가
// 자동으로 붙고, 서버 컴포넌트가 그 자리에서 다시 렌더된다.
export default function AutoRefresh({ intervalMs }: { intervalMs: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => {
      // 모달(native <dialog showModal>)이 열려 있는 동안에는 새로고침을 건너뛴다.
      // router.refresh() 가 열린 모달을 닫아버려 내용을 읽던 사용자의 흐름을 끊기 때문.
      // 모달을 닫으면 다음 tick 부터 다시 새로고침이 재개된다.
      if (typeof document !== "undefined" && document.querySelector("dialog[open]")) {
        return;
      }
      router.refresh();
    }, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, router]);
  return null;
}
