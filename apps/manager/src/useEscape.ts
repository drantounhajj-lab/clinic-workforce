import { useEffect } from "react";

/** Closes a dialog with the Escape key (pass null when no dialog is open). */
export function useEscape(onClose: (() => void) | null) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}
