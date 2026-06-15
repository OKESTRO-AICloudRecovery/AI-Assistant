"use client";

import { useEffect, useMemo, useState } from "react";

// 클라이언트 사이드 페이지네이션 공통 훅 + 컨트롤.
// 이미 메모리에 있는 배열(필터/소유자 격리까지 끝난 목록)을 페이지로 잘라 보여주는 데 쓴다.

export function usePagination<T>(items: T[], pageSize = 20) {
  const [page, setPage] = useState(1);
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  // 필터/검색으로 항목이 줄어 현재 페이지가 범위를 벗어나면 마지막 페이지로 보정.
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const pageItems = useMemo(
    () => items.slice((page - 1) * pageSize, page * pageSize),
    [items, page, pageSize],
  );

  return { pageItems, page, setPage, totalPages, total, pageSize };
}

export function PaginationControls({
  page,
  totalPages,
  onChange,
}: {
  page: number;
  totalPages: number;
  onChange: (p: number) => void;
}) {
  if (totalPages <= 1) return null;
  const nums = pageNumbers(page, totalPages);
  return (
    <nav className="pagination" aria-label="페이지네이션">
      <button
        type="button"
        className="btn pagination__btn"
        disabled={page <= 1}
        onClick={() => onChange(page - 1)}
      >
        이전
      </button>
      {nums.map((n, i) =>
        n === "…" ? (
          <span key={`gap-${i}`} className="pagination__gap" aria-hidden>
            …
          </span>
        ) : (
          <button
            type="button"
            key={n}
            className={`btn pagination__num${n === page ? " pagination__num--active" : ""}`}
            onClick={() => onChange(n)}
            aria-current={n === page ? "page" : undefined}
          >
            {n}
          </button>
        ),
      )}
      <button
        type="button"
        className="btn pagination__btn"
        disabled={page >= totalPages}
        onClick={() => onChange(page + 1)}
      >
        다음
      </button>
    </nav>
  );
}

// 1 … (page-1) page (page+1) … total — 처음/끝은 항상 보이고 현재 주변만 펼친다.
function pageNumbers(page: number, total: number): (number | "…")[] {
  const wanted = new Set<number>([1, total, page, page - 1, page + 1]);
  const sorted = [...wanted].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b);
  const out: (number | "…")[] = [];
  let prev = 0;
  for (const n of sorted) {
    if (prev && n - prev > 1) out.push("…");
    out.push(n);
    prev = n;
  }
  return out;
}
