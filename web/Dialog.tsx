import { useEffect, useId, useLayoutEffect, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import "../public/dialog.css";

type DialogProps = {
  title: string;
  children: ReactNode;
  onClose: () => void;
  className?: string;
  backdropClassName?: string;
  backdropId?: string;
  id?: string;
  contentId?: string;
  /** Existing dialogs can keep their own heading while still receiving a name. */
  showHeader?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocusFallbackRef?: RefObject<HTMLElement | null>;
  preferRestoreFocusFallbackRef?: RefObject<boolean>;
  closeClassName?: string;
  contentClassName?: string;
};

const focusable = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

const activeDialogs: HTMLElement[] = [];

function dialogFocusables(dialog: HTMLElement) {
  return [...dialog.querySelectorAll<HTMLElement>(focusable)]
    .filter((element) => !element.hidden && element.getClientRects().length > 0);
}

/**
 * A modal dialog with a stable accessible name, keyboard containment and
 * focus restoration. Visual classes remain supplied by each product surface.
 */
export function Dialog({
  title,
  children,
  onClose,
  className = "dialog",
  backdropClassName = "dialog-backdrop",
  backdropId,
  id,
  contentId,
  showHeader = true,
  initialFocusRef,
  restoreFocusFallbackRef,
  preferRestoreFocusFallbackRef,
  closeClassName = "dialog-close",
  contentClassName,
}: DialogProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  if (!returnFocusRef.current && typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
    // Capture during render, before a descendant's React autoFocus runs.
    returnFocusRef.current = document.activeElement;
  }
  const generatedTitleId = useId();
  const titleId = `${id ?? generatedTitleId}-title`;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    activeDialogs.push(dialog);

    // Let descendants with autoFocus retain their intended initial field.
    queueMicrotask(() => {
      if (!dialog.isConnected || activeDialogs.at(-1) !== dialog) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && dialog.contains(active)) return;
      const preferred = initialFocusRef?.current;
      (preferred && dialog.contains(preferred) ? preferred : dialogFocusables(dialog)[0] ?? dialog).focus();
    });

    return () => {
      const index = activeDialogs.lastIndexOf(dialog);
      if (index >= 0) activeDialogs.splice(index, 1);
      const returnFocus = preferRestoreFocusFallbackRef?.current
        ? restoreFocusFallbackRef?.current
        : returnFocusRef.current?.isConnected
          ? returnFocusRef.current
          : restoreFocusFallbackRef?.current;
      queueMicrotask(() => {
        const top = activeDialogs.at(-1);
        if (returnFocus?.isConnected && (!top || top.contains(returnFocus))) returnFocus.focus();
      });
    };
  }, [initialFocusRef, preferRestoreFocusFallbackRef, restoreFocusFallbackRef]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || activeDialogs.at(-1) !== dialog) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        // The dashboard registers this globally to create an item. It cannot
        // act while the user is completing another dialog.
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const trapFocus = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (!dialog || activeDialogs.at(-1) !== dialog) return;
    const items = dialogFocusables(dialog);
    if (!items.length) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = items[0];
    const last = items.at(-1)!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      id={backdropId}
      className={backdropClassName}
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <section
        ref={dialogRef}
        id={id}
        className={className}
        role="dialog"
        aria-modal="true"
        aria-label={showHeader ? undefined : title}
        aria-labelledby={showHeader ? titleId : undefined}
        tabIndex={-1}
        onKeyDownCapture={trapFocus}
      >
        {showHeader ? (
          <header className="dialog-header">
            <h2 id={titleId}>{title}</h2>
            <button type="button" className={closeClassName} aria-label="閉じる" onClick={onClose}>
              ×
            </button>
          </header>
        ) : null}
        {contentClassName ? <div id={contentId} className={contentClassName}>{children}</div> : children}
      </section>
    </div>,
    document.body,
  );
}
