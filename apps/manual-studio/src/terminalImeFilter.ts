export interface ImeDuplicateFilter {
  onCompositionStart(): void;
  onCompositionEnd(data: string, now?: number): void;
  shouldSuppress(data: string, now?: number): boolean;
}

const NON_ASCII_RE = /[^\x00-\x7f]/;
const CONTROL_ONLY_RE = /^[\x00-\x1f\x7f]+$/;

/**
 * Guard against duplicate IME commit payloads emitted by xterm.js CompositionHelper
 * on Windows WebView2 when compositionend races with keydown(229) / textarea flush.
 */
export function createImeDuplicateFilter(windowMs = 120): ImeDuplicateFilter {
  let endedAt = -Infinity;
  let committedText = "";
  let sentCommittedOnce = false;
  let lastNonAsciiData = "";
  let lastNonAsciiAt = -Infinity;

  return {
    onCompositionStart() {
      committedText = "";
      sentCommittedOnce = false;
      endedAt = -Infinity;
      lastNonAsciiData = "";
      lastNonAsciiAt = -Infinity;
    },
    onCompositionEnd(data: string, now = Date.now()) {
      committedText = data;
      sentCommittedOnce = Boolean(
        data && data === lastNonAsciiData && now - lastNonAsciiAt <= windowMs,
      );
      endedAt = now;
    },
    shouldSuppress(data: string, now = Date.now()): boolean {
      if (!data || CONTROL_ONLY_RE.test(data)) {
        return false;
      }
      const withinWindow = now - endedAt <= windowMs;
      if (withinWindow && committedText && data === committedText) {
        if (!sentCommittedOnce) {
          sentCommittedOnce = true;
          lastNonAsciiData = NON_ASCII_RE.test(data) ? data : "";
          lastNonAsciiAt = now;
          return false;
        }
        // Suppress the single duplicate emission and clear state so a genuine
        // subsequent entry of the same word is never blocked.
        committedText = "";
        sentCommittedOnce = false;
        lastNonAsciiData = "";
        return true;
      }
      if (!withinWindow) {
        committedText = "";
        sentCommittedOnce = false;
      }
      // Fallback when compositionend fires with empty event.data on some IMEs:
      // suppress an identical non-ASCII string emitted twice within the commit window.
      if (
        withinWindow &&
        NON_ASCII_RE.test(data) &&
        data === lastNonAsciiData &&
        now - lastNonAsciiAt <= windowMs
      ) {
        lastNonAsciiData = "";
        return true;
      }
      if (NON_ASCII_RE.test(data)) {
        lastNonAsciiData = data;
        lastNonAsciiAt = now;
      } else {
        lastNonAsciiData = "";
      }
      return false;
    },
  };
}
