const LETTER = ".artifact--letter, .syndication-artifact--letter";
const fitted = new WeakSet();

/** Shrink a letter journal toward the parchment. Leave a window the GM already made smaller. */
export function letterWindowSize({ sheetWidth, sheetHeight, letterHeight, chromeHeight, viewportHeight }) {
  const width = 640;
  const height = Math.min(viewportHeight * 0.92, Math.ceil(letterHeight + chromeHeight));
  const next = {
    width: Math.max(480, Math.round(Math.min(sheetWidth, width))),
    height: Math.max(280, Math.round(height)),
  };
  if (sheetHeight <= next.height + 48 && sheetWidth <= next.width + 24) return null;
  return next;
}

export function installLetterSheetFit(app, html) {
  const root = html?.[0] ?? html ?? app?.element;
  if (!root?.querySelector || !app || fitted.has(app)) return;
  if (root.querySelector(".editor-content, .ProseMirror, [contenteditable='true']")) return;
  const letters = root.querySelectorAll(LETTER);
  if (letters.length !== 1) return;
  fitted.add(app);
  const run = () => {
    if (!letters[0].isConnected || typeof app.setPosition !== "function") return;
    const sheet = app.element ?? root.closest?.(".application, .app") ?? root;
    const sheetBox = sheet.getBoundingClientRect?.();
    const letterBox = letters[0].getBoundingClientRect?.();
    if (!sheetBox?.height || !letterBox?.height) return;
    const header = sheet.querySelector?.(".window-header")?.getBoundingClientRect?.().height ?? 36;
    const chromeHeight = header + 28;
    const next = letterWindowSize({
      sheetWidth: sheetBox.width,
      sheetHeight: sheetBox.height,
      letterHeight: letterBox.height,
      chromeHeight,
      viewportHeight: root.ownerDocument?.defaultView?.innerHeight ?? 900,
    });
    if (next) app.setPosition(next);
  };
  const fonts = root.ownerDocument?.fonts;
  if (fonts?.ready?.then) fonts.ready.then(run);
  else run();
}

export function registerLetterSheetHooks(hooks = globalThis.Hooks) {
  if (!hooks?.on) return;
  for (const name of ["renderJournalEntrySheet", "renderJournalSheet", "renderJournalEntryPageSheet", "renderJournalTextPageSheet", "renderJournalPageSheet"]) {
    hooks.on(name, (app, html) => installLetterSheetFit(app, html));
  }
}
