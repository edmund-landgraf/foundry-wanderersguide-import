import { splitFoundryTableCells } from "./inlineMechanics.mjs";
/** Foundry v14 journal text pages: render Markdown to HTML for `text.content`, keep source in `text.markdown`. */

const AREA_CODE = /^\s*([A-Z]{1,3}\d+(?:[-.]\d+)*[a-z]?)(?=$|[\s:.,\u2013\u2014-])/;

/** Prefer "H12 — Security Corridor" over a bare "H12" page or journal name. */
export function fullerJournalTitle(...names) {
  const values = names.map((name) => String(name ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
  let best = values[0] ?? "";
  for (const name of values) {
    const code = AREA_CODE.exec(name)?.[1];
    const bestCode = AREA_CODE.exec(best)?.[1];
    if (code && name !== code && (!bestCode || best === bestCode || name.length > best.length)) best = name;
  }
  return best;
}

export const FOUNDRY_JOURNAL_FORMAT_HTML = 1;
export const FOUNDRY_JOURNAL_FORMAT_MARKDOWN = 2;

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripHtmlTags(html) {
  return html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function normalizeTitle(value) {
  return String(value ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&mdash;|&ndash;|&#8212;|&#8211;/gi, " ")
    .replace(/&middot;|&#183;|&#8226;/gi, " ")
    .replace(/[\u2014\u2013\u2012\u2212\-\u00B7\u2022]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function titleBlockPattern(target) {
  return (inner) => normalizeTitle(stripHtmlTags(inner)) === target;
}

/** Length of one leading title block on a line, or 0. The rest of the line is kept. */
function leadingTitleBlockLength(line, target) {
  const trimmed = line.trim();
  if (!trimmed) return 0;
  const offset = line.length - line.trimStart().length;
  const matches = titleBlockPattern(target);
  const html = trimmed.match(/^<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/i);
  if (html && matches(html[2])) return offset + html[0].length;
  const paragraph = trimmed.match(/^<p\b[^>]*>([\s\S]*?)<\/p>/i);
  if (paragraph && matches(paragraph[1])) return offset + paragraph[0].length;
  const md = trimmed.match(/^#{1,6}\s+(\S.*?)$/);
  if (md && matches(md[1])) return line.length;
  const bold = trimmed.match(/^(\*\*|__)([\s\S]+)\1$/);
  if (bold && normalizeTitle(bold[2]) === target) return line.length;
  if (normalizeTitle(trimmed) === target) return line.length;
  return 0;
}

/** Drop leading lines that repeat the journal page title (Foundry already shows the name). */
export function stripLeadingTitleHeading(source, pageName) {
  const target = normalizeTitle(pageName);
  if (!target || typeof source !== "string") return source;

  let text = source.replace(/^\uFEFF/, "");
  let changed = true;
  while (changed) {
    changed = false;
    const lines = text.split(/\r?\n/);
    let i = 0;
    while (i < lines.length && !lines[i].trim()) i += 1;
    if (i >= lines.length) break;
    const length = leadingTitleBlockLength(lines[i], target);
    if (!length) break;
    const rest = lines[i].slice(length).replace(/^\s+/, "");
    if (rest) lines[i] = rest;
    else lines.splice(i, 1);
    while (i < lines.length && !lines[i].trim()) lines.splice(i, 1);
    text = lines.join("\n");
    changed = true;
  }
  return text;
}

function safeImageHref(href) {
  const normalized = String(href ?? "").trim();
  if (!normalized) return "";
  if (/^[a-z][a-z\d+.-]*:/i.test(normalized) && !/^https?:/i.test(normalized)) return "";
  if (/^[\s\x00-\x1f]*\/\//.test(normalized) || /[\x00-\x1f]/.test(normalized)) return "";
  return normalized;
}

const HTML_IMG_TAG = /<img\b[^>]*>/gi;
const MD_IMG = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?\s*\)/g;

/** Image-page sources plus `<img>` and Markdown image targets in journal text. */
export function collectJournalImageSources(pages) {
  const urls = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string") return;
    const src = value.trim();
    if (!src || seen.has(src) || src.startsWith("data:") || /^(?:worlds|icons)\//.test(src)) return;
    seen.add(src);
    urls.push(src);
  };
  for (const page of pages ?? []) {
    if (page?.type === "image") add(page.src);
    const text = typeof page?.text === "string" ? page.text : "";
    for (const tag of text.matchAll(HTML_IMG_TAG)) {
      const src = tag[0].match(/\bsrc\s*=\s*(["'])([^"']+)\1/i);
      if (src) add(src[2]);
    }
    for (const match of text.matchAll(MD_IMG)) add(match[2]);
  }
  return urls;
}

/** Point journal HTML and Markdown images at copies already stored in the world. */
export function rewriteJournalImageRefs(text, lookup) {
  if (typeof text !== "string" || typeof lookup !== "function") return text;
  const localFor = (src) => {
    const local = lookup(String(src).trim());
    return typeof local === "string" && local ? local : "";
  };
  return text
    .replace(HTML_IMG_TAG, (tag) => tag.replace(/\bsrc\s*=\s*(["'])([^"']+)\1/i, (full, quote, src) => {
      const local = localFor(src);
      return local ? `src=${quote}${local}${quote}` : full;
    }))
    .replace(MD_IMG, (full, alt, src) => {
      const local = localFor(src);
      return local ? `![${alt}](${local})` : full;
    });
}

function inlineMarkdown(text) {
  let html = escapeHtml(text);
  html = html.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt, href) => {
    const src = safeImageHref(href);
    if (!src) return alt;
    return `<img src="${src}" alt="${alt}">`;
  });
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label, href) => {
    // Allow ordinary web links and relative/fragment targets, never executable schemes.
    const normalized = href.trim();
    if (/^[a-z][a-z\d+.-]*:/i.test(normalized) && !/^(https?|mailto):/i.test(normalized)) return label;
    if (/^[\s\x00-\x1f]*\/\//.test(normalized) || /[\x00-\x1f]/.test(normalized)) return label;
    return `<a href="${normalized}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  return html;
}

function isTableRow(line) {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.includes("|", 1);
}

function parseTableCells(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return splitFoundryTableCells(trimmed);
}

function isTableSeparator(line) {
  if (!isTableRow(line)) return false;
  const cells = parseTableCells(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseTableAlignments(separator) {
  return parseTableCells(separator).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function tableCellAlignStyle(align) {
  if (align === "center") return ' style="text-align:center"';
  if (align === "right") return ' style="text-align:right"';
  return "";
}

function renderMarkdownTable(rows) {
  const headerCells = parseTableCells(rows[0]);
  const alignments = parseTableAlignments(rows[1]);
  const bodyRows = rows.slice(2);

  const thead = `<thead><tr>${headerCells
    .map((cell, index) => `<th${tableCellAlignStyle(alignments[index] ?? "left")}>${inlineMarkdown(cell)}</th>`)
    .join("")}</tr></thead>`;

  const tbody =
    bodyRows.length > 0
      ? `<tbody>${bodyRows
          .map((row) => {
            const cells = parseTableCells(row);
            return `<tr>${cells
              .map(
                (cell, index) =>
                  `<td${tableCellAlignStyle(alignments[index] ?? "left")}>${inlineMarkdown(cell)}</td>`
              )
              .join("")}</tr>`;
          })
          .join("")}</tbody>`
      : "";

  return `<table>${thead}${tbody}</table>`;
}

/** Mirrors `markdownToHtml` in src/shared/textContentHtml.ts for Foundry runtime (no Node deps). */
/**
 * If `line` closes a {{descriptive}} / {{note}} / {{gm}} block, return the
 * text that belongs inside the block: everything before the closing `}}`,
 * plus any trailing HTML end-tags after it (`... }}</p>`). A lone `}}`
 * returns an empty string. Returns null when the line is not a closer.
 */
export function splitCurlyBlockCloser(line) {
  if (typeof line !== "string") return null;
  const match = line.trim().match(/^(.*)\}\}((?:\s*<\/[A-Za-z][A-Za-z0-9]*>)*)\s*$/);
  if (!match) return null;
  return `${match[1]}${match[2]}`;
}

/** Walk from the line after a curly opener to its matching closer. */
export function takeCurlyBlock(lines, start) {
  let end = start + 1;
  let nesting = 1;
  while (end < lines.length) {
    const candidate = lines[end].trim();
    if (/^\{\{[A-Za-z]+(?:,[A-Za-z]+)*$/.test(candidate)) nesting += 1;
    if (splitCurlyBlockCloser(lines[end]) !== null && --nesting === 0) break;
    end += 1;
  }
  if (end >= lines.length) return null;
  const closerBody = splitCurlyBlockCloser(lines[end]) ?? "";
  const innerLines = lines.slice(start + 1, end);
  if (closerBody) innerLines.push(closerBody);
  return { end, inner: innerLines.join("\n") };
}

export function markdownToHtml(markdown) {
  const lines = typeof markdown === "string" ? markdown.split(/\r?\n/) : [];
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push("<hr />");
      i += 1;
      continue;
    }

    const curly = trimmed.match(/^\{\{([A-Za-z]+)((?:,[A-Za-z]+)*)$/);
    if (curly) {
      const kind = curly[1].toLowerCase();
      const className = curlyBlockClass(kind);
      if (className) {
        const closed = takeCurlyBlock(lines, i);
        if (closed) {
          const inner = markdownToHtml(closed.inner);
          blocks.push(`<div class="${className}">${inner}</div>`);
          i = closed.end + 1;
          continue;
        }
      }
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const marker = quoteLines[0]?.match(/^\[!([A-Za-z]+)\](?:\s+(.*))?$/);
      const className = marker ? ADMONITION_CLASS[marker[1].toUpperCase()] : "";
      if (className) {
        const title = marker[2]?.trim();
        quoteLines.shift();
        const heading = title ? `<h5>${inlineMarkdown(title)}</h5>` : "";
        blocks.push(`<div class="${className}">${heading}${markdownToHtml(quoteLines.join("\n"))}</div>`);
      } else {
        blocks.push(`<blockquote>${markdownToHtml(quoteLines.join("\n"))}</blockquote>`);
      }
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(`<h${level}>${inlineMarkdown(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inlineMarkdown(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${inlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    if (isTableRow(trimmed)) {
      const tableRows = [];
      while (
        i < lines.length &&
        (isTableRow(lines[i].trim()) || (!lines[i].trim() && isTableRow((lines[i + 1] ?? "").trim())))
      ) {
        if (lines[i].trim()) tableRows.push(lines[i].trim());
        i += 1;
      }
      if (tableRows.length >= 1 && !(tableRows.length >= 2 && isTableSeparator(tableRows[1]))) {
        tableRows.splice(1, 0, `| ${parseTableCells(tableRows[0]).map(() => "---").join(" | ")} |`);
      }
      blocks.push(renderMarkdownTable(tableRows));
      continue;
    }

    const paraLines = [];
    while (i < lines.length && lines[i].trim()) {
      const line = lines[i].trim();
      // Native authoring can place a heading, list, quote, or table immediately
      // after prose without an empty separator. Don't collapse it into a paragraph.
      if (paraLines.length && (/^(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+|\{\{[A-Za-z]+(?:,[A-Za-z]+)*$)/.test(line) ||
          /^(-{3,}|\*{3,}|_{3,})$/.test(line) || isTableRow(line))) break;
      paraLines.push(line);
      i += 1;
    }
    blocks.push(`<p>${inlineMarkdown(paraLines.join(" "))}</p>`);
  }

  return blocks.join("\n");
}

/** Marker → Foundry purpose class. Same set as AMBA body markdown. */
const ADMONITION_CLASS = {
  READALOUD: "read-aloud",
  DESCRIPTIVE: "read-aloud",
  BOXEDTEXT: "read-aloud",
  NOTE: "gm-note",
  TIP: "gm-note",
  GM: "gm-note",
  DESIGNER: "gm-note",
  SIDEBAR: "sidebar",
  HANDOUT: "player-handout",
  WARNING: "warning-note",
  CAUTION: "warning-note",
  IMPORTANT: "warning-note",
  DANGER: "warning-note",
  TREASURE: "treasure",
  REWARD: "treasure",
  TRAP: "trap-card",
  HAZARD: "hazard-card",
  MAP: "map-note",
  LOCATION: "map-note",
  RULE: "rules-note",
  RULES: "rules-note",
  SECRET: "gm-only",
  SPOILER: "gm-only",
};

function curlyBlockClass(kind) {
  if (kind === "descriptive") return "read-aloud";
  if (kind === "note" || kind === "gm") return "gm-note";
  return "";
}

/** True when markdown or HTML still contains a GM curly block, admonition, or GM-class element. */
export function sourceNeedsJournalGmSplit(source) {
  const raw = typeof source === "string" ? source : "";
  if (/gm-only|gm-note|secret|spoiler/i.test(raw)) return true;
  if (/(?:^|\n)\s*\{\{\s*(note|gm)\b/i.test(raw)) return true;
  return /(?:^|\n)\s*>\s*\[!(?:NOTE|TIP|GM|DESIGNER|SECRET|SPOILER)\]/i.test(raw);
}

const JOURNAL_DOCUMENT_CLASS = "amba-journal-document";
const STYLE_TAG = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const LEADING_CSS = /^\s*((?:\/\*[\s\S]*?\*\/\s*)*(?:@media\b[^{]+\{[\s\S]*?\}|[^{}@<][^{]*\{[\s\S]*?\}|\s+)+)(?=\s*<)/;

function stripDangerousCss(css) {
  return String(css ?? "")
    .replace(/<\/style/gi, "")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/expression\s*\(/gi, "(")
    .replace(/javascript:/gi, "")
    .replace(/-moz-binding\s*:/gi, "invalid:");
}

function scopeJournalCss(css, scope = `.${JOURNAL_DOCUMENT_CLASS}`) {
  const safe = stripDangerousCss(css);
  return safe.replace(/(^|})\s*([^@{}][^{]*)\{/g, (full, brace, selectors) => {
    const scoped = selectors.split(",").map((selector) => {
      const trimmed = selector.trim();
      if (!trimmed) return trimmed;
      if (trimmed.startsWith(scope)) return trimmed;
      if (/^(html|body|:root)$/i.test(trimmed)) return scope;
      return `${scope} ${trimmed}`;
    }).filter(Boolean).join(", ");
    return `${brace} ${scoped} {`;
  });
}

function recoverLeadingCss(html) {
  if (/<style\b/i.test(html) || /^\s*</.test(html)) return html;
  const match = LEADING_CSS.exec(html);
  if (!match) return html;
  return `<style>${match[1].trim()}</style>${html.slice(match[0].length)}`;
}

function extractStyleBlocks(html) {
  const styles = [];
  const body = html.replace(STYLE_TAG, (_full, css) => {
    const trimmed = String(css ?? "").trim();
    if (trimmed) styles.push(trimmed);
    return "";
  });
  return { styles, body };
}

function cleanJournalMarkup(html) {
  const clean = globalThis.foundry?.utils?.cleanHTML;
  if (typeof clean === "function") return String(clean(html) ?? "").trim();
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\b(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "$1=$2#$2")
    .trim();
}

/** Keep authored CSS. Foundry cleanHTML drops <style> tags, which is why journals lost their document look. */
export function sanitizeJournalHtml(html) {
  const raw = recoverLeadingCss(typeof html === "string" ? html : "");
  const extracted = extractStyleBlocks(raw);
  const body = cleanJournalMarkup(extracted.body);
  if (!extracted.styles.length) return body;
  const css = scopeJournalCss(extracted.styles.join("\n"));
  const inner = body.includes(`class="${JOURNAL_DOCUMENT_CLASS}"`)
    ? body
    : `<div class="${JOURNAL_DOCUMENT_CLASS}">${body}</div>`;
  return `<style>${css}</style>${inner}`.trim();
}

/**
 * @param {string} source Raw journal body from the publish manifest
 * @param {"html"|"markdown"} format
 * @param {string} [pageName]
 */
export function buildFoundryJournalText(source, format, pageName) {
  const raw = typeof source === "string" ? source : "";
  const cleaned = stripLeadingTitleHeading(raw, pageName);

  if (format === "markdown") {
    const markdown = cleaned;
    const content = sanitizeJournalHtml(markdownToHtml(markdown));
    return { format: FOUNDRY_JOURNAL_FORMAT_MARKDOWN, content, markdown };
  }

  return { format: FOUNDRY_JOURNAL_FORMAT_HTML, content: sanitizeJournalHtml(cleaned) };
}