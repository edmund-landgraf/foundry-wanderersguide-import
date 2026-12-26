/** Type declarations for the Foundry bridge journal HTML/markdown helpers. */
export const FOUNDRY_JOURNAL_FORMAT_HTML: 1;
export const FOUNDRY_JOURNAL_FORMAT_MARKDOWN: 2;

export function stripLeadingTitleHeading(source: string, pageName?: string): string;
export function markdownToHtml(markdown: string): string;

export function splitCurlyBlockCloser(line: unknown): string | null;
export function takeCurlyBlock(
  lines: string[],
  start: number,
): { end: number; inner: string } | null;
export function sourceNeedsJournalGmSplit(source: unknown): boolean;

export function buildFoundryJournalText(
  source: string,
  format: "html" | "markdown",
  pageName?: string,
): {
  format: typeof FOUNDRY_JOURNAL_FORMAT_HTML | typeof FOUNDRY_JOURNAL_FORMAT_MARKDOWN;
  content: string;
  markdown?: string;
};