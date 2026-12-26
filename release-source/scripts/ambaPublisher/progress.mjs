/**
 * One persistent Foundry notification for an AMBA publish. Each step replaces the
 * previous message, and a ticker refreshes it every few seconds during silent gaps
 * so the GM can see the publish is still working.
 */
export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

export function createPublishProgress({ notifications = globalThis.ui?.notifications, intervalMs = 3000, now = () => Date.now(), setInterval: setI = globalThis.setInterval, clearInterval: clearI = globalThis.clearInterval } = {}) {
  const started = now();
  let step = "Starting";
  let current = null;
  let lastShown = started;
  let timer = null;
  let done = false;

  const remove = () => {
    if (!current) return;
    try {
      if (typeof notifications?.remove === "function") notifications.remove(current);
      else current?.remove?.();
    } catch {
      // notification already gone
    }
    current = null;
  };
  const show = (level, message, options = { permanent: true }) => {
    remove();
    current = notifications?.[level]?.(message, options) ?? null;
    lastShown = now();
  };
  const working = () => `Publishing from AMBA\u2026 ${step} (${formatElapsed(now() - started)})`;

  show("info", working());
  timer = setI?.(() => {
    if (done) return;
    if (now() - lastShown >= intervalMs - 50) show("info", `Publishing from AMBA\u2026 still working: ${step} (${formatElapsed(now() - started)})`);
  }, intervalMs);

  const stop = () => {
    done = true;
    if (timer != null) clearI?.(timer);
    timer = null;
    remove();
  };

  return {
    step(message) {
      if (done) return;
      step = String(message);
      show("info", working());
    },
    complete(level, message) {
      stop();
      notifications?.[level]?.(`${message} (${formatElapsed(now() - started)})`, { permanent: level !== "info" });
    },
    fail(message) {
      stop();
      notifications?.error?.(`${message} (after ${formatElapsed(now() - started)})`, { permanent: true });
    },
    get elapsedMs() {
      return now() - started;
    },
  };
}