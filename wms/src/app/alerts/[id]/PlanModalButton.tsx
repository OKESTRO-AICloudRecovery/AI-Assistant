"use client";

import { useEffect, useRef, useState } from "react";

// 버튼 클릭 → native <dialog> 가 모달로 열리고 본문(JSON 등)을 보여준다.
// Esc · 백드롭 클릭 · 닫기 버튼으로 닫힌다.
export default function PlanModalButton({
  label,
  title,
  children,
  variant = "default",
}: {
  label: string;
  title: string;
  children: React.ReactNode;
  variant?: "default" | "primary" | "danger";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // open state 는 디버그 / 향후 lazy render 용으로만 유지. children 은 항상 렌더한다.
  const [, setOpen] = useState(false);

  // 백드롭 클릭 처리 — dialog 자체의 click 이벤트에서 target 이 dialog 인지로 판정한다.
  // (dialog 의 ::backdrop 자체는 자식 요소 click 이 아님)
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    function onClick(e: MouseEvent) {
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside) close();
    }
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, []);

  function show() {
    setOpen(true);
    ref.current?.showModal();
  }

  function close() {
    setOpen(false);
    ref.current?.close();
  }

  const cls =
    variant === "primary"
      ? "btn btn--primary"
      : variant === "danger"
      ? "btn btn--danger"
      : "btn";

  return (
    <>
      <button type="button" className={cls} onClick={show}>
        {label}
      </button>
      <dialog ref={ref} className="modal" onClose={() => setOpen(false)}>
        <div className="modal__header">
          <h3 className="modal__title">{title}</h3>
          <button
            type="button"
            className="modal__close"
            aria-label="닫기"
            onClick={close}
          >
            ×
          </button>
        </div>
        <div className="modal__body">{children}</div>
        <div className="modal__footer">
          <button type="button" className="btn" onClick={close}>
            닫기
          </button>
        </div>
      </dialog>
    </>
  );
}
