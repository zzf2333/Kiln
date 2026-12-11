import { useEffect } from "react";

const DEFAULT_BLUR_GRACE_MS = 2_000;

/**
 * Freezes CSS animations via `data-bg-paused="true"` on `:root` whenever the page is hidden
 * (`document.hidden`) or remains unfocused (`!document.hasFocus()`) past a short grace period.
 * Prevents the 34 infinite CSS animations (18 paint-heavy) from burning CPU/GPU in background
 * desktop windows on macOS/Windows/Linux.
 */
export function useBackgroundAnimationPause(blurGraceMs = DEFAULT_BLUR_GRACE_MS): void {
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    let blurTimer: ReturnType<typeof setTimeout> | null = null;

    const clearBlurTimer = (): void => {
      if (blurTimer !== null) {
        clearTimeout(blurTimer);
        blurTimer = null;
      }
    };

    const setPaused = (paused: boolean): void => {
      if (paused) {
        document.documentElement.dataset.bgPaused = "true";
      } else {
        delete document.documentElement.dataset.bgPaused;
      }
    };

    const syncNow = (): void => {
      clearBlurTimer();
      if (document.hidden) {
        setPaused(true);
        return;
      }
      if (typeof document.hasFocus === "function" && !document.hasFocus()) {
        if (blurGraceMs <= 0) {
          setPaused(true);
        } else {
          blurTimer = setTimeout(() => {
            blurTimer = null;
            if (
              document.hidden ||
              (typeof document.hasFocus === "function" && !document.hasFocus())
            ) {
              setPaused(true);
            }
          }, blurGraceMs);
        }
        return;
      }
      setPaused(false);
    };

    const onFocus = (): void => {
      clearBlurTimer();
      if (!document.hidden) setPaused(false);
    };

    const onBlur = (): void => {
      clearBlurTimer();
      if (document.hidden || blurGraceMs <= 0) {
        setPaused(true);
        return;
      }
      blurTimer = setTimeout(() => {
        blurTimer = null;
        if (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus())) {
          setPaused(true);
        }
      }, blurGraceMs);
    };

    const onVisibilityChange = (): void => {
      syncNow();
    };

    syncNow();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);

    return () => {
      clearBlurTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      delete document.documentElement.dataset.bgPaused;
    };
  }, [blurGraceMs]);
}
