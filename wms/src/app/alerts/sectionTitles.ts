import type { AlertStatus } from "@/lib/stats";

// 상태별 알람 섹션의 제목과 빈 상태 안내 — 서버/클라이언트 양쪽에서 import 한다.
// (AlertListSection 이 "use client" 라 거기서 export 하면 서버 컴포넌트에서 import 시
// undefined 가 되는 Next.js 동작 때문에 별도 모듈로 분리.)
export const STATUS_SECTION_TITLES: Record<
  AlertStatus,
  { title: string; emptyText: string }
> = {
  unseen: {
    title: "안 본 알람",
    emptyText: "안 본 알람이 없습니다.",
  },
  regenerating: {
    title: "해결책 재생성 중",
    emptyText: "해결책 재생성 중인 알람이 없습니다.",
  },
  in_progress: {
    title: "수행 중",
    emptyText: "수행 중인 알람이 없습니다.",
  },
  done: {
    title: "수행 완료 (해결 확인 대기)",
    emptyText: "수행 완료 후 해결 확인 대기 중인 알람이 없습니다.",
  },
  resolved: {
    title: "해결 완료",
    emptyText: "해결 완료된 알람이 없습니다.",
  },
};
