"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * An accessible modal dialog: `role="dialog"` named by its title, focus moves in and is kept in (Tab and Shift+Tab wrap),
 * Escape and a click on the backdrop close it, the page behind does not scroll, and focus goes back to what opened it.
 * `dismissible={false}` (while a transaction is in flight) turns Escape and the backdrop off.
 * Render it only while it is open: it takes focus when it mounts.
 */
export function Modal({ title, onClose, dismissible = true, children }: { title: string; onClose: () => void; dismissible?: boolean; children: ReactNode }) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef({ onClose, dismissible });
  const pressedOnBackdrop = useRef(false);

  useEffect(() => {
    closeRef.current = { onClose, dismissible };
  });

  useEffect(() => {
    const el = panel.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (closeRef.current.dismissible) {
          event.preventDefault();
          closeRef.current.onClose();
        }
        return;
      }
      if (event.key !== "Tab") return;
      const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) {
        event.preventDefault();
        el.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (!el.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === el)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = overflow;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return (
    <div
      data-testid="modal-backdrop"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-4"
      onMouseDown={(event) => {
        pressedOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (pressedOnBackdrop.current && event.target === event.currentTarget && closeRef.current.dismissible) closeRef.current.onClose();
        pressedOnBackdrop.current = false;
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="max-h-[100dvh] w-full max-w-[560px] overflow-y-auto rounded-t-2xl border border-line bg-panel p-5 outline-none sm:rounded-2xl sm:p-7"
      >
        <h2 id={titleId} className="m-0 mb-4 font-display text-[34px] font-bold leading-none">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}
