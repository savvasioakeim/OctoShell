/** Asks before something is removed. */
import { useEffect, useRef } from "react";

export function ConfirmRemove({
  title,
  message,
  children,
  confirmLabel = "Remove",
  disabled,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: React.ReactNode;
  children?: React.ReactNode;
  confirmLabel?: string;
  disabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      cancel.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md rounded-xl border border-edge bg-panel p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-semibold text-gray-100">{title}</h3>
        <p className="mt-2 text-xs leading-relaxed text-muted">{message}</p>

        {children}

        <div className="mt-4 flex justify-end gap-2">
          <button
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={disabled}
            className="rounded-lg bg-red-500/20 px-3 py-1.5 text-sm text-red-300 transition-colors hover:bg-red-500/30 disabled:opacity-50"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
