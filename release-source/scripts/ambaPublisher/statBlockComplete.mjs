import { enrichFoundryMechanics } from "./inlineMechanics.mjs";
import { collectSourceReferences, createReferenceResolver, enrichReferences, normalizeLanguage, referenceAnchor } from "./references.mjs";
// Fill-only completion of AMBA-published PF2e Actors from the authored stat block.
// A custom creature or trap reaches Foundry with AC/HP/saves but, depending on which Bridge
// or PF2 Import path made the Actor, can miss level, attributes, skills, languages, traits,
// Strike bonuses, actions, passives, immunities/resistances/weaknesses, senses, other speeds,
// ranged Strike range, and hazard actions. Nothing here overwrites a value that
// a GM could have set: every field is written only while it still holds the PF2e default.
const SCOPE = "amba-bridge";
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const raw = (doc) => (typeof doc?.toObject === "function" ? doc.toObject() : doc);
const rows = (collection) => Array.from(collection?.contents ?? collection ?? []);
const get = (object, path) => path.split(".").reduce((value, key) => value?.[key], object);
const norm = (value) => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();

const RESERVED = new Set([
  "perception", "languages", "skills", "str", "dex", "con", "int", "wis", "cha", "items", "ac", "hp", "fort", "ref", "will",
  "speed", "melee", "ranged", "immunities", "resistances", "weaknesses", "senses", "stealth", "description", "disable",
  "reset", "routine", "hardness", "trigger", "effect", "requirements", "frequency", "damage", "saves", "traits", "source",
]);
const SIZES = { tiny: "tiny", small: "sm", medium: "med", large: "lg", huge: "huge", gargantuan: "grg" };
const RARITIES = new Set(["common", "uncommon", "rare", "unique"]);
const SKILL_SLUGS = new Set(["acrobatics", "arcana", "athletics", "crafting", "deception", "diplomacy", "intimidation", "medicine", "nature", "occultism", "performance", "religion", "society", "stealth", "survival", "thievery"]);

const esc = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function decode(value) {
  return String(value ?? "").replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, "&");
}

/** Keep authored markup but never script, style or event handlers. */
export function safeHtml(html) {
  return String(html ?? "")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(?:class|style|data-[a-z-]+)\s*=\s*("[^"]*"|'[^']*')/gi, (full) => /^\sdata-(?:wg-type|wg-id|pf2-reference-kind)\s*=/i.test(full) ? full : "")
    .trim();
}

/** Canonical export mechanics; shared with the AMBA journal renderer. */
export function enrichPf2eText(html) { return enrichFoundryMechanics(html); }

/** Enrich in place when the stored HTML still matches the unenriched source (or is already that source plus earlier enrichers). */
export function enrichExistingHtml(stored, source) {
  const current = String(stored ?? "");
  const parsed = source ? enrichPf2eText(source) : "";
  if (!current.trim()) return parsed || current;
  // The previous fill left the raw AMBA artifact HTML in description. Replace that
  // with the parsed, enriched HTML rather than enriching the artifact wrapper in place.
  if (parsed && looksLikeRawArtifactHtml(current) && !looksLikeRawArtifactHtml(parsed)) return parsed;
  const next = enrichPf2eText(current);
  if (next !== current) return next;
  if (parsed && current.trim() === String(source).trim() && parsed !== current) return parsed;
  return undefined;
}

function looksLikeRawArtifactHtml(html) {
  return /class="[^"]*(?:module-section--hazard|artifact--trap|aon-stat-block|kicker|trap-title)[^"]*"/i.test(String(html));
}

/**
 * AMBA stat-block HTML (or the plain text PF2 Search stores) to labelled lines.
 * Strong tags that open a line are its label; action icons become tokens.
 */
export function parseStatBlock(html, preserveTables = false) {
  let s = String(html ?? "");
  const notes = [];
  const referenceAnchors = new Map();
  const tables = new Map();
  let markerPrefix = "\uE000";
  while (s.includes(markerPrefix)) markerPrefix += "\uE000";
  s = s.replace(/<aside\b[^>]*data-amba-stat-ignore[^>]*>[\s\S]*?<\/aside>/gi, "");
  s = s.replace(/<(div|aside)\b[^>]*class="[^"]*\bgm-note\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => {
    notes.push(inner);
    return "";
  });
  const traits = [];
  s = s.replace(/<div\b[^>]*class="[^"]*\baon-traits\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi, (_m, inner) => {
    for (const t of inner.matchAll(/<span\b[^>]*>([^<]+)<\/span>/gi)) traits.push(decode(t[1]).trim());
    return "";
  });
  let subtitle = "";
  s = s.replace(/<p\b[^>]*class="[^"]*\bsubtitle\b[^"]*"[^>]*>([\s\S]*?)<\/p>/gi, (_m, inner) => {
    subtitle = decode(inner.replace(/<[^>]+>/g, "")).trim();
    return "";
  });
  let kicker = "";
  s = s.replace(/<span\b[^>]*class="[^"]*\bkicker\b[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, (_m, inner) => {
    kicker = decode(inner.replace(/<[^>]+>/g, "")).trim();
    return "";
  });
  let sourceLine = "";
  s = s.replace(/<p\b[^>]*class="[^"]*\baon-stat-block-source\b[^"]*"[^>]*>([\s\S]*?)<\/p>/gi, (_m, inner) => {
    sourceLine = decode(inner.replace(/<[^>]+>/g, "")).trim();
    return "";
  });
  s = s.replace(/<span\b[^>]*title="(Single Action|Two Actions|Three Actions|Reaction|Free Action)"[^>]*>[^<]*<\/span>/gi,
    (_m, kind) => ` \u27EA${{ "single action": "1", "two actions": "2", "three actions": "3", reaction: "r", "free action": "f" }[kind.toLowerCase()]}\u27EB `);
  if (preserveTables) {
    s = s.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (table) => {
      const marker = markerPrefix + "table" + tables.size + "\uE001";
      tables.set(marker, enrichPf2eText(safeHtml(table)));
      return "\n" + marker + "\n";
    });
  }
  // Protect typed anchors at their authored occurrence while the stat parser
  // extracts plain mechanics. Only sanitized reconstructed anchors are restored.
  s = s.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, (anchor) => {
    const ref = collectSourceReferences(anchor)[0];
    if (!ref) return anchor;
    const marker = markerPrefix + referenceAnchors.size + "\uE001";
    referenceAnchors.set(marker, ref);
    return marker;
  });
  const plainReferences = value => {
    for (const [marker, ref] of referenceAnchors) value = value.split(marker).join(ref.label);
    return value;
  };
  s = s.replace(/<strong>([\s\S]*?)<\/strong>/gi, (_m, inner) => `\u27E6${inner.replace(/<[^>]+>/g, "").trim()}\u27E7`);
  s = s.replace(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>/gi, "\n");
  s = s.replace(/<br\s*\/?>|<\/(?:div|p|li|header|section|article|tr)>/gi, "\n").replace(/<[^>]+>/g, "");
  s = decode(s)
    .replace(/[\u25C6\u2666]{3}/g, " \u27EA3\u27EB ").replace(/[\u25C6\u2666]{2}/g, " \u27EA2\u27EB ").replace(/[\u25C6\u2666]/g, " \u27EA1\u27EB ")
    .replace(/\u25C7/g, " \u27EAf\u27EB ").replace(/[\u21BA\u21BB]/g, " \u27EAr\u27EB ");
  const lines = s.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter((line) => line && !/^(?:creature|hazard)\s+[+-]?\d+$/i.test(line)).map((line) => {
    const m = /^\u27E6([^\u27E7]+)\u27E7\s*(.*)$/.exec(line);
    const referenceRest = m ? m[2].trim() : line;
    return { label: m ? plainReferences(m[1]).trim() : null, rest: plainReferences(referenceRest), referenceRest, ...(tables.has(referenceRest) ? { table: tables.get(referenceRest) } : {}) };
  });
  return { lines, traits, subtitle, kicker, sourceLine, notes, referenceAnchors };
}

function bodyHtml(text, anchors = new Map()) {
  let withStrong = esc(text).replace(/\u27E6([^\u27E7]+)\u27E7/g, "<strong>$1</strong>").replace(/\s*\u27EA[123rf]\u27EB\s*/g, " ").trim();
  for (const [marker, ref] of anchors) withStrong = withStrong.split(marker).join(referenceAnchor(ref));
  return enrichPf2eText(withStrong);
}

/** Named abilities (not Strikes, not the fixed stat lines): actions, reactions, passives. */
export function parseAbilities(lines, anchors = new Map(), keepContinuation = false) {
  const out = [];
  let previous = null;
  for (const line of lines) {
    if (!line.label) {
      if (keepContinuation && previous) previous.description += line.table ?? `<p>${bodyHtml(line.referenceRest ?? line.rest, anchors)}</p>`;
      continue;
    }
    previous = null;
    if (RESERVED.has(norm(line.label))) continue;
    let rest = line.rest;
    let kind = "passive";
    let count = null;
    const token = /^\u27EA([123rf])\u27EB\s*/.exec(rest);
    if (token) {
      rest = rest.slice(token[0].length);
      kind = token[1] === "r" ? "reaction" : token[1] === "f" ? "free" : "action";
      count = /[123]/.test(token[1]) ? Number(token[1]) : null;
    }
    let traits = [];
    const tm = /^\(([^)]*)\)\s*/.exec(rest);
    if (tm) {
      traits = tm[1].split(",").map((t) => norm(t).replace(/ /g, "-")).filter(Boolean);
      rest = rest.slice(tm[0].length);
    }
    const rich = (line.referenceRest ?? line.rest).replace(/^\u27EA([123rf])\u27EB\s*/, "").replace(/^\([^)]*\)\s*/, "");
    previous = { name: line.label, actionType: kind, actions: count, traits, description: `<p>${bodyHtml(rich, anchors)}</p>` };
    out.push(previous);
  }
  return out;
}

export function actionItemData(ability, extraFlags = {}) {
  return {
    name: ability.name,
    type: "action",
    system: {
      actionType: { value: ability.actionType },
      actions: { value: ability.actions ?? null },
      traits: { value: ability.traits ?? [] },
      description: { value: ability.description ?? "" },
    },
    flags: { [SCOPE]: { statBlockAction: true, ...extraFlags } },
  };
}

/** Hazard stat block: stealth, description, disable, routine, reset, trigger/effect reaction, named actions. */
export function parseHazardStatBlock(html, title) {
  // Keep outcome tables in the section or named ability that owns them.
  const parsed = parseStatBlock(html, true);
  const orphanTables = [];
  // AoN and custom cards use both **Stealth** DC N and **Stealth DC** N.
  parsed.lines = parsed.lines.map(line => norm(line.label) === "stealth dc"
    ? { ...line, label: "Stealth", rest: "DC " + line.rest, referenceRest: "DC " + line.referenceRest }
    : line);
  const sections = {};
  const sectionTables = {};
  const richSections = new Set(["description", "disable", "routine", "reset", "trigger", "effect"]);
  let current = null;
  let namedAbility = false;
  for (const line of parsed.lines) {
    if (line.label && RESERVED.has(norm(line.label))) {
      current = norm(line.label);
      namedAbility = false;
      sections[current] = sections[current] ? `${sections[current]} ${line.referenceRest}` : line.referenceRest;
    } else if (line.label) {
      current = null;
      namedAbility = true;
    } else if (line.table) {
      if (richSections.has(current)) (sectionTables[current] ??= []).push(line.table);
      else if (!namedAbility) orphanTables.push(line.table);
    } else if (current) {
      sections[current] = `${sections[current]}\n${line.referenceRest}`;
    }
  }
  const para = (text) => (text ? text.split("\n").map((p) => `<p>${bodyHtml(p, parsed.referenceAnchors)}</p>`).join("") : "");
  const plain = (text) => decode(String(text ?? "").replace(/[\u27E6\u27E7]/g, "")).replace(/\s*\u27EA[123rf]\u27EB\s*/g, " ").trim();
  const tablesFor = key => (sectionTables[key] ?? []).join("");
  const actions = parseAbilities(parsed.lines, parsed.referenceAnchors, true);
  if (sections.trigger || sections.effect || tablesFor("trigger") || tablesFor("effect")) {
    actions.unshift({
      name: String(title ?? "").trim() || "Trigger",
      actionType: "reaction",
      actions: null,
      traits: [],
      description: [
        sections.trigger || tablesFor("trigger") ? `<p><strong>Trigger</strong> ${bodyHtml(sections.trigger ?? "", parsed.referenceAnchors)}</p>${tablesFor("trigger")}` : "",
        (sections.trigger || tablesFor("trigger")) && (sections.effect || tablesFor("effect")) ? "<hr />" : "",
        sections.effect || tablesFor("effect") ? `<p><strong>Effect</strong> ${bodyHtml(sections.effect ?? "", parsed.referenceAnchors)}</p>${tablesFor("effect")}` : "",
      ].join(""),
    });
  }
  let stealth;
  if (sections.stealth) {
    const text = plain(sections.stealth);
    const dc = /^DC\s*(\d+)\s*(.*)$/i.exec(text);
    const mod = /^\+?(\d+)\s*(.*)$/.exec(text);
    if (dc) stealth = { value: Number(dc[1]) - 10, details: bodyHtml(dc[2].trim(), parsed.referenceAnchors) };
    else if (mod) stealth = { value: Number(mod[1]), details: bodyHtml(mod[2].trim(), parsed.referenceAnchors) };
  }
  const gm = parsed.notes.map((note) => enrichPf2eText(safeHtml(note.replace(/<span\b[^>]*sidebar-title[^>]*>([\s\S]*?)<\/span>/i, "<strong>$1</strong>")))).filter(Boolean);
  const description = [para(sections.description), tablesFor("description"), ...orphanTables, ...gm.map((note) => `<section class="secret">${note}</section>`)].join("");
  const traits = [...new Set([...parsed.traits, ...parsed.subtitle.split(/[\u00B7|,]/)].map((t) => norm(t).replace(/ /g, "-")).filter(Boolean))];
  return {
    isComplex: /\bcomplex\b/i.test(parsed.kicker) || Boolean(sections.routine),
    traits,
    stealth,
    immunities: parseImmunityList(plain(sections.immunities)),
    description,
    disable: (sections.disable ? bodyHtml(plain(sections.disable), parsed.referenceAnchors) : "") + tablesFor("disable"),
    routine: (sections.routine ? bodyHtml(plain(sections.routine), parsed.referenceAnchors) : "") + tablesFor("routine"),
    reset: (sections.reset ? bodyHtml(plain(sections.reset), parsed.referenceAnchors) : "") + tablesFor("reset"),
    actions,
  };
}

const DEFAULT_LAND_SPEED = 25;
const OTHER_SPEEDS = ["fly", "climb", "swim", "burrow"];
const SENSE_TYPES = new Set([
  "bloodsense", "darkvision", "echolocation", "electromagnetic-sense", "greater-darkvision",
  "infrared-vision", "lifesense", "low-light-vision", "magicsense", "motion-sense", "scent",
  "see-invisibility", "spiritsense", "thoughtsense", "tremorsense", "truesight", "wavesense",
]);
const SENSE_ACUITIES = new Set(["precise", "imprecise", "vague"]);
const SENSES_WITH_MANDATORY_ACUITIES = {
  darkvision: "precise", echolocation: "precise", "greater-darkvision": "precise",
  "infrared-vision": "precise", "low-light-vision": "precise", "see-invisibility": "precise", truesight: "precise",
};

function slugType(value) {
  return norm(value).replace(/ /g, "-");
}

function allowedSlug(slug, allowed) {
  return !allowed || allowed.has(slug);
}

/** "death effects, disease, poison" -> [{ type: "death-effects" }, ...] */
export function parseImmunityList(raw, allowed) {
  return String(raw ?? "")
    .split(/,\s*(?![^()]*\))/)
    .map((part) => part.replace(/;$/, "").trim())
    .filter(Boolean)
    .flatMap((part) => {
      const type = slugType(part);
      return type && allowedSlug(type, allowed) ? [{ type }] : [];
    });
}

/** "piercing 5, slashing 3 (except magical)" -> [{ type, value, exceptions? }] */
export function parseDefenseValueList(raw, allowed) {
  return String(raw ?? "")
    .split(/,\s*(?![^()]*\))/)
    .map((part) => part.replace(/;$/, "").trim())
    .filter(Boolean)
    .flatMap((part) => {
      const match = /^(.+?)\s+(\d+)\s*(?:\((.{1,80})\))?$/.exec(part);
      if (!match) return [];
      const type = slugType(match[1]);
      if (!type || !allowedSlug(type, allowed)) return [];
      const row = { type, value: Number(match[2]) };
      const notes = (match[3] ?? "").trim();
      const except = /^except\s+(.+)$/i.exec(notes);
      if (except) {
        const exceptions = except[1].split(/\s+or\s+|\s*,\s*/).map((e) => slugType(e)).filter(Boolean);
        if (exceptions.length) row.exceptions = exceptions;
      }
      const doubleVs = /^(?:double\s+vs\.?|double\s+against)\s+(.+)$/i.exec(notes);
      if (doubleVs) {
        const vs = doubleVs[1].split(/\s+or\s+|\s*,\s*/).map((e) => slugType(e)).filter(Boolean);
        if (vs.length) row.doubleVs = vs;
      }
      return [row];
    });
}

/** "25 feet, fly 40 feet, climb 15 feet" -> { normal, fly, climb, ... } */
export function parseSpeedLine(raw) {
  const text = String(raw ?? "");
  const speeds = {};
  const normal = /(\d+)\s*feet/i.exec(text);
  if (normal) speeds.normal = Number(normal[1]);
  for (const match of text.matchAll(/\b(swim|fly|climb|burrow)\s+(\d+)\s*feet/gi)) {
    speeds[match[1].toLowerCase()] = Number(match[2]);
  }
  return speeds;
}

/**
 * Perception rest: "+9; darkvision, scent (imprecise) 30 feet".
 * Known sense types become perception.senses entries; leftover text is details.
 */
export function parseSenseList(raw, allowed) {
  const afterScore = String(raw ?? "").replace(/^[+\-\u2212]?\d+\s*;?\s*/, "").trim();
  if (!afterScore) return { senses: [], details: "" };
  const senses = [];
  const leftover = [];
  const known = allowed ?? SENSE_TYPES;
  for (const part of afterScore.split(/,\s*(?![^()]*\))/)) {
    const text = part.trim();
    if (!text) continue;
    const match = /^((?:greater\s+)?darkvision|low-?light\s+vision|see\s+invisibility|infrared\s+vision|[a-z][a-z0-9]+(?:\s+[a-z0-9]+){0,3})\s*(?:\((precise|imprecise|vague)\))?\s*(?:(\d+)\s*feet)?$/i.exec(text);
    const type = match ? slugType(match[1]) : "";
    if (!match || !type || !known.has(type)) {
      leftover.push(text);
      continue;
    }
    const sense = { type };
    const acuity = SENSES_WITH_MANDATORY_ACUITIES[type] ?? (match[2] && SENSE_ACUITIES.has(match[2].toLowerCase()) ? match[2].toLowerCase() : undefined);
    if (acuity) sense.acuity = acuity;
    if (match[3]) sense.range = Number(match[3]);
    else sense.range = null;
    senses.push(sense);
  }
  return { senses, details: leftover.join(", ") };
}

function parseStrikeRange(text) {
  const value = String(text ?? "");
  const inc = /range\s+increment\s+(\d+)/i.exec(value) || /range-increment-(\d+)/i.exec(value);
  if (inc) return { increment: Number(inc[1]), max: null };
  const max = /(?:^|,|\()\s*range\s+(\d+)/i.exec(value) || /(?:^|,|\s)range-(\d+)\b/i.exec(value);
  if (max) return { increment: null, max: Number(max[1]) };
  const thrown = /thrown\s+(\d+)/i.exec(value) || /thrown-(\d+)/i.exec(value);
  if (thrown) return { increment: Number(thrown[1]), max: null };
  return undefined;
}

function parseStrikeTraits(raw) {
  return String(raw ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .flatMap((t) => {
      if (/^range(\s+increment)?\s+\d+/i.test(t) || /^(?:range-increment|range)-\d+$/i.test(t)) return [];
      const thrown = /^thrown(?:\s+|-)(\d+)(?:\s*(?:feet|ft))?$/i.exec(t);
      if (thrown) return [`thrown-${thrown[1]}`];
      return [slugType(t)].filter(Boolean);
    });
}

function parseStrikeDamage(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return {};
  const match = /^([0-9]+d[0-9]+(?:\s*[+\-]\s*\d+)?)\s*(?:(\w+))?/i.exec(text);
  if (!match) return {};
  return {
    damage: match[1].replace(/\s+/g, ""),
    ...(match[2] ? { damageType: match[2].toLowerCase() } : {}),
  };
}

/** Melee/Ranged stat lines. NPC attacks stay Foundry item type "melee"; ranged is system.range. */
export function parseStrikeLines(lines) {
  const out = [];
  for (const line of lines ?? []) {
    const kind = line?.label ? norm(line.label) : "";
    if (kind !== "melee" && kind !== "ranged") continue;
    let rest = String(line.rest ?? "").replace(/^\u27EA[123rf]\u27EB\s*/, "").replace(/\u27E6Damage\u27E7/gi, "Damage").trim();
    const match = /^(.+?)\s+([+\-\u2212]\d+)\s*(?:\(([^)]*)\))?\s*(?:,\s*)?(?:Damage\s+(.+))?$/i.exec(rest);
    if (!match) continue;
    const bonus = Number(String(match[2]).replace(/[\u2212]/g, "-").replace(/^\+/, ""));
    const paren = match[3] ?? "";
    const range = parseStrikeRange(paren) ?? parseStrikeRange(rest);
    out.push({
      name: match[1].replace(/\s+/g, " ").trim(),
      bonus: Number.isFinite(bonus) ? bonus : undefined,
      kind,
      traits: parseStrikeTraits(paren),
      ...(range ? { range } : {}),
      ...parseStrikeDamage(match[4]),
    });
  }
  return out;
}

function emptyList(value) {
  return !Array.isArray(value) || value.length === 0;
}

function rangeIsDefault(range) {
  return range == null || (range.increment == null && range.max == null);
}

/** Custom creature extras the typed payload lacks: languages, traits, size, abilities, notes, defenses, senses, speeds, strikes. */
export function parseCreatureStatBlock(html, allowed = {}) {
  const parsed = parseStatBlock(html);
  const byLabel = (name) => parsed.lines.find((line) => line.label && norm(line.label) === name)?.rest;
  const languages = (byLabel("languages") ?? "").split(/[,;]/).map((l) => l.trim()).filter(Boolean);
  let size;
  let rarity;
  const traits = [];
  for (const t of parsed.traits) {
    const key = t.toLowerCase();
    if (SIZES[key]) size = SIZES[key];
    else if (RARITIES.has(key)) rarity = key;
    else traits.push(norm(t).replace(/ /g, "-"));
  }
  const items = parsed.lines.find(line => line.label && norm(line.label) === "items")?.referenceRest;
  const intro = parsed.lines.find((line) => !line.label && !/^custom creature/i.test(line.rest));
  const publicNotes = intro ? `<p>${bodyHtml(intro.referenceRest, parsed.referenceAnchors)}</p>` : "";
  const gm = parsed.notes.map((note) => enrichPf2eText(safeHtml(note.replace(/<span\b[^>]*sidebar-title[^>]*>([\s\S]*?)<\/span>/i, "<strong>$1</strong>")))).filter(Boolean);
  const privateNotes = [items ? `<p><strong>Items</strong> ${bodyHtml(items, parsed.referenceAnchors)}</p>` : "", ...gm].join("");
  const source = /^(?:custom creature\s*[-\u2014\u2013]\s*)?([^\u00B7]+?)(?:\s*\u00B7.*)?$/i.exec(parsed.sourceLine);
  const sensed = parseSenseList(byLabel("perception"), allowed.senses);
  return {
    languages, traits, size, rarity, publicNotes, privateNotes,
    immunities: parseImmunityList(byLabel("immunities") || byLabel("immunity"), allowed.immunityTypes),
    resistances: parseDefenseValueList(byLabel("resistances") || byLabel("resistance"), allowed.resistanceTypes),
    weaknesses: parseDefenseValueList(byLabel("weaknesses") || byLabel("weakness"), allowed.weaknessTypes),
    senses: sensed.senses,
    senseDetails: sensed.details,
    speeds: parseSpeedLine(byLabel("speed")),
    strikes: parseStrikeLines(parsed.lines),
    abilities: parseAbilities(parsed.lines, parsed.referenceAnchors),
    sourceTitle: source?.[1]?.trim() ?? "",
  };
}

function strikeName(value) {
  return norm(value).replace(/ strike$/, "");
}

/**
 * Work out, without touching Foundry, what is missing on a live Actor.
 * Returns dotted `system.*` updates, items to create and item patches.
 */
export function planActorCompletion(actor, candidate, ctx = {}) {
  const live = raw(actor) ?? {};
  const system = live.system ?? {};
  const flags = live.flags?.[SCOPE] ?? actor?.flags?.[SCOPE] ?? {};
  const plan = { update: {}, create: [], patch: [], notes: [] };
  const type = live.type ?? actor?.type;
  const html = candidate?.pf2e?.statText;
  const items = rows(actor?.items).map((item) => raw(item));
  const hasItem = (name, types) => items.some((item) => norm(item.name) === norm(name) && (!types || types.includes(item.type)));
  const set = (path, value) => { plan.update[path] = value; };
  const moduleTitle = ctx.moduleTitle || "";
  const publication = system.details?.publication;
  const needsPublication = (title) => title && publication && !String(publication.title ?? "").trim();
  if (flags.compendiumUuid || candidate?.pf2e?.compendiumUuid) return plan;

  if (candidate?.kind === "hazard" && type === "hazard") {
    const stats = candidate.pf2e?.stats ?? {};
    const level = stats.level ?? candidate.pf2e?.searchHints?.level;
    const haz = html ? parseHazardStatBlock(html, candidate.title) : null;
    if (level != null && Number.isFinite(Number(level)) && system.details?.level?.value !== Number(level) && (system.details?.level?.value ?? 1) <= 1) {
      set("system.details.level.value", Number(level));
    }
    if (haz) {
      const oldDump = String(system.details?.description ?? "").trim();
      // Rewrite when empty, still the raw AMBA HTML, still the unenriched parse, or the same
      // text with only missing @Check/@Damage markers. A GM rewrite is left alone.
      const nextDescription = enrichExistingHtml(oldDump, haz.description);
      if (nextDescription && nextDescription !== oldDump) set("system.details.description", nextDescription);
      if (haz.isComplex && system.details?.isComplex !== true) set("system.details.isComplex", true);
      for (const key of ["disable", "routine", "reset"]) {
        const current = String(system.details?.[key] ?? "");
        const next = enrichExistingHtml(current, haz[key]);
        if (next && next !== current) set(`system.details.${key}`, next);
      }
      const traits = [...new Set([...(system.traits?.value ?? []), ...haz.traits.filter((t) => !ctx.hazardTraits || ctx.hazardTraits.has(t))])];
      if (traits.length !== (system.traits?.value ?? []).length) set("system.traits.value", traits);
      if (haz.immunities.length && !(system.attributes?.immunities ?? []).length) {
        const immunities = haz.immunities.filter(i => !ctx.immunityTypes || ctx.immunityTypes.has(i.type));
        if (immunities.length) set("system.attributes.immunities", immunities);
      }
      const stealth = system.attributes?.stealth;
      if (haz.stealth) {
        // Older Bridge builds wrote the printed DC into the modifier field, which shows as DC + 10.
        const wrote = stealth?.value === haz.stealth.value + 10;
        if (stealth?.value == null || wrote) set("system.attributes.stealth.value", haz.stealth.value);
        const details = String(stealth?.details ?? "");
        const nextDetails = enrichExistingHtml(details, haz.stealth.details);
        if (nextDetails && nextDetails !== details) set("system.attributes.stealth.details", nextDetails);
      }
      for (const ability of haz.actions) {
        const existing = items.find((item) => norm(item.name) === norm(ability.name) && ["action", "melee"].includes(item.type));
        if (!existing) {
          plan.create.push(actionItemData(ability));
          continue;
        }
        if (!existing.flags?.[SCOPE]?.statBlockAction) continue;
        const current = String(existing.system?.description?.value ?? "");
        const next = enrichExistingHtml(current, ability.description);
        if (next && next !== current) plan.patch.push({ _id: existing._id, "system.description.value": next });
      }
    }
    if (needsPublication(moduleTitle)) set("system.details.publication.title", moduleTitle);
    return plan;
  }

  if (candidate?.kind === "creature" && type === "npc") {
    const stats = candidate.pf2e?.stats ?? {};
    const extra = html ? parseCreatureStatBlock(html, ctx) : null;
    const level = stats.level ?? candidate.pf2e?.searchHints?.level;
    const curLevel = system.details?.level?.value;
    if (level != null && Number.isFinite(Number(level)) && curLevel !== Number(level) && (curLevel ?? 0) <= 1) {
      set("system.details.level.value", Number(level));
    }
    for (const key of ["str", "dex", "con", "int", "wis", "cha"]) {
      const want = stats.attributes?.[key];
      if (want != null && Number(want) !== 0 && !Number(system.abilities?.[key]?.mod)) set(`system.abilities.${key}.mod`, Number(want));
    }
    if (stats.perception != null && Number(stats.perception) !== 0 && !Number(system.perception?.mod)) {
      set("system.perception.mod", Number(stats.perception));
    }
    for (const skill of stats.skills ?? []) {
      const slug = norm(skill.name).replace(/ /g, "");
      if (skill.bonus == null) continue;
      if (/lore$/.test(slug) || !SKILL_SLUGS.has(slug)) {
        const loreName = /lore$/i.test(String(skill.name)) ? String(skill.name).trim() : `${String(skill.name).trim()} Lore`;
        if (!hasItem(loreName, ["lore"])) plan.create.push({ name: loreName, type: "lore", system: { mod: { value: Number(skill.bonus) } }, flags: { [SCOPE]: { statBlockLore: true } } });
      } else if (system.skills?.[slug]?.base == null) {
        set(`system.skills.${slug}.base`, Number(skill.bonus));
      }
    }
    if (extra) {
      const known = ctx.languages;
      const have = system.details?.languages?.value ?? [];
      if (extra.languages.length && !have.length) {
        const languageMap = known ? Object.fromEntries([...known].map(key => [key, key])) : undefined;
        const slugs = extra.languages.map(l => normalizeLanguage(l, languageMap));
        const ok = [...new Set(slugs.filter(Boolean))];
        const other = extra.languages.filter((_l, i) => !slugs[i]);
        if (ok.length) set("system.details.languages.value", ok);
        if (other.length && !String(system.details?.languages?.details ?? "").trim()) set("system.details.languages.details", other.join(", "));
      }
      const traits = [...new Set([...(system.traits?.value ?? []), ...extra.traits.filter((t) => !ctx.creatureTraits || ctx.creatureTraits.has(t))])];
      if (traits.length !== (system.traits?.value ?? []).length) set("system.traits.value", traits);
      if (extra.size && (system.traits?.size?.value ?? "med") === "med" && extra.size !== "med") set("system.traits.size.value", extra.size);
      if (extra.rarity && (system.traits?.rarity ?? "common") === "common" && extra.rarity !== "common") set("system.traits.rarity", extra.rarity);
      if (extra.publicNotes && !String(system.details?.publicNotes ?? "").trim()) set("system.details.publicNotes", extra.publicNotes);
      if (extra.privateNotes && !String(system.details?.privateNotes ?? "").trim()) set("system.details.privateNotes", extra.privateNotes);
      if (extra.immunities.length && emptyList(system.attributes?.immunities)) set("system.attributes.immunities", extra.immunities);
      if (extra.resistances.length && emptyList(system.attributes?.resistances)) set("system.attributes.resistances", extra.resistances);
      if (extra.weaknesses.length && emptyList(system.attributes?.weaknesses)) set("system.attributes.weaknesses", extra.weaknesses);
      if (extra.senses.length && emptyList(system.perception?.senses)) set("system.perception.senses", extra.senses);
      if (extra.senseDetails && !String(system.perception?.details ?? "").trim()) set("system.perception.details", extra.senseDetails);
      for (const ability of extra.abilities) {
        const existing = items.find((item) => norm(item.name) === norm(ability.name));
        if (!existing) {
          plan.create.push(actionItemData(ability));
          continue;
        }
        if (!existing.flags?.[SCOPE]?.statBlockAction) continue;
        const current = String(existing.system?.description?.value ?? "");
        const next = enrichExistingHtml(current, ability.description);
        if (next && next !== current) plan.patch.push({ _id: existing._id, "system.description.value": next });
      }
    }
    const authoredSpeed = extra?.speeds ?? {};
    const statSpeed = stats.speed ?? {};
    const land = authoredSpeed.normal ?? statSpeed.value;
    const currentLand = system.attributes?.speed?.value;
    if (land != null && Number.isFinite(Number(land)) && (currentLand == null || Number(currentLand) === DEFAULT_LAND_SPEED) && Number(land) !== Number(currentLand ?? DEFAULT_LAND_SPEED)) {
      set("system.attributes.speed.value", Number(land));
    }
    const otherFromHtml = OTHER_SPEEDS.filter((key) => authoredSpeed[key] != null).map((type) => ({ type, value: Number(authoredSpeed[type]) }));
    const otherFromStats = Object.entries(statSpeed.other ?? {}).filter(([key, value]) => OTHER_SPEEDS.includes(key) && value != null).map(([type, value]) => ({ type, value: Number(value) }));
    const others = otherFromHtml.length ? otherFromHtml : otherFromStats;
    if (others.length && emptyList(system.attributes?.speed?.otherSpeeds)) set("system.attributes.speed.otherSpeeds", others);

    // NPC attacks are PF2e Item type "melee" for both melee and ranged; ranged is system.range.
    const strikesByName = new Map();
    for (const strike of stats.strikes ?? []) {
      if (!strike?.name) continue;
      strikesByName.set(strikeName(strike.name), { ...strike });
    }
    for (const strike of extra?.strikes ?? []) {
      if (!strike?.name) continue;
      const key = strikeName(strike.name);
      const prior = strikesByName.get(key) ?? {};
      strikesByName.set(key, { ...prior, ...strike, name: prior.name ?? strike.name });
    }
    for (const strike of strikesByName.values()) {
      if (!strike?.name) continue;
      const existing = items.find((item) => item.type === "melee" && strikeName(item.name) === strikeName(strike.name));
      const system2 = {};
      if (strike.bonus != null) system2.bonus = { value: Number(strike.bonus) };
      if (strike.damage) system2.damageRolls = { damage: { damage: strike.damage, ...(strike.damageType ? { damageType: strike.damageType } : {}) } };
      if (Array.isArray(strike.traits) && strike.traits.length) system2.traits = { value: strike.traits };
      if (strike.range) system2.range = strike.range;
      if (!existing) {
        plan.create.push({ name: strike.name, type: "melee", system: system2, flags: { [SCOPE]: { statBlockStrike: true } } });
        continue;
      }
      if (strike.range && rangeIsDefault(existing.system?.range) && Number(existing.system?.bonus?.value ?? 0) !== 0) {
        plan.patch.push({ _id: existing._id, "system.range": strike.range });
      }
      // An untouched stub Strike has bonus 0. Anything else was set by someone.
      if (Number(existing.system?.bonus?.value ?? 0) !== 0) continue;
      const patch = { _id: existing._id };
      if (system2.bonus) patch["system.bonus.value"] = system2.bonus.value;
      if (system2.damageRolls) patch["system.damageRolls"] = system2.damageRolls;
      if (system2.traits && !(existing.system?.traits?.value ?? []).length) patch["system.traits.value"] = system2.traits.value;
      if (system2.range && rangeIsDefault(existing.system?.range)) patch["system.range"] = system2.range;
      if (Object.keys(patch).length > 1) plan.patch.push(patch);
    }
    const title = moduleTitle || extra?.sourceTitle;
    if (needsPublication(title)) set("system.details.publication.title", title);
  }
  return plan;
}

function referenceComparable(value) {
  return String(value ?? "")
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, "$1")
    .replace(/@(?:UUID|Check|Damage|Template)\[(?:[^\[\]]|\[[^\]]*\])*\]\{([^{}]*)\}/g, "$1")
    .replace(/\s*@(?:Check|Damage|Template)\[(?:[^\[\]]|\[[^\]]*\])*\]/g, "")
    .replace(/\s+/g," ").trim();
}
// A visible label is not a reference identity. Existing UUIDs may be
// GM-selected, so enrich live text instead of rebuilding it from source.
function hasExistingUuid(value) {
  return typeof value === "string" && /@UUID\[/i.test(value);
}
/** Apply the plan. Failures are returned, never thrown, so one bad actor cannot stop a publish. */
export async function completeAmbaActor(actor, candidate, ctx = {}) {
  const report = { actor: actor?.name, updated: [], created: [], patched: [], error: undefined };
  try {
    const flags = actor?.flags?.[SCOPE];
    if (!actor || flags?.origin === "wgui") return report;
    if (ctx.inCombat?.(actor)) return report;
    const plan = planActorCompletion(actor, candidate, ctx);
    if (ctx.packs && !flags?.compendiumUuid && !candidate?.pf2e?.compendiumUuid && !raw(actor)?._stats?.compendiumSource) {
      const resolve = ctx.referenceResolver ?? createReferenceResolver(ctx.packs);
      const coverage = { resolved: 0, alias: 0, missing: 0, ambiguous: 0, unavailable: 0, nativeTrait: 0, nativeCheck: 0, nativeLanguage: 0, languageAlias: 0, nativeTemplate: 0 };
      const enrich = async (text) => {
        const result = await enrichReferences(text, resolve);
        for (const key of Object.keys(coverage)) coverage[key] += result.stats[key] ?? 0;
        return result.html;
      };
      const current = raw(actor);
      const liveItems = rows(actor.items).map(raw);
      const enrichPreservingUuid = (source, old) => enrich(hasExistingUuid(old) ? old : source);
      for (const key of Object.keys(plan.update)) {
        if (/^system\.details\.(?:description|publicNotes|privateNotes|disable|routine|reset)$/.test(key) || key === "system.attributes.stealth.details") {
          if (typeof plan.update[key] !== "string") continue;
          const old = get(current,key);
          const next = await enrichPreservingUuid(plan.update[key],old);
          if (next === old) delete plan.update[key];
          else plan.update[key] = next;
        }
      }
      for (const item of plan.create) {
        if (typeof item.system?.description?.value === "string") item.system.description.value = await enrich(item.system.description.value);
      }
      for (const patch of plan.patch) {
        if (typeof patch["system.description.value"] !== "string") continue;
        const old = liveItems.find(item=>item._id===patch._id)?.system?.description?.value;
        const next = await enrichPreservingUuid(patch["system.description.value"],old);
        if (next === old) delete patch["system.description.value"];
        else patch["system.description.value"] = next;
      }
      plan.patch = plan.patch.filter(patch=>Object.keys(patch).length>1);
      // Existing generated fields may have no mechanical update scheduled.
      // Only upgrade text still matching the authored version; don't touch GM edits.
      if (candidate?.pf2e?.statText && flags?.ambaId) {
        const hazard = candidate.kind === "hazard";
        const parsed = hazard ? parseHazardStatBlock(candidate.pf2e.statText, candidate.title) : parseCreatureStatBlock(candidate.pf2e.statText, ctx);
        const fieldSources = hazard ? {
          "system.details.description":parsed.description, "system.details.disable":parsed.disable,
          "system.details.routine":parsed.routine, "system.details.reset":parsed.reset,
          "system.attributes.stealth.details":parsed.stealth?.details
        } : {"system.details.publicNotes":parsed.publicNotes, "system.details.privateNotes":parsed.privateNotes};
        for (const [key,source] of Object.entries(fieldSources)) {
          if (key in plan.update || !source) continue;
          const old = get(current,key);
          if (typeof old !== "string" || referenceComparable(old) !== referenceComparable(source)) continue;
          const next = await enrichPreservingUuid(source,old);
          if (next !== old && referenceComparable(next) === referenceComparable(old)) plan.update[key] = next;
        }
        for (const item of liveItems) {
          if (!item.flags?.[SCOPE]?.statBlockAction || item._stats?.compendiumSource || plan.patch.some(row=>row._id===item._id && "system.description.value" in row)) continue;
          const source = (hazard?parsed.actions:parsed.abilities).find(ability=>norm(ability.name)===norm(item.name))?.description;
          const old = item.system?.description?.value;
          if (!source || typeof old !== "string" || referenceComparable(old)!==referenceComparable(source)) continue;
          const next = await enrichPreservingUuid(source,old);
          if (next!==old && referenceComparable(next)===referenceComparable(old)) plan.patch.push({_id:item._id,"system.description.value":next});
        }
      }
      report.referenceCoverage = coverage;
    }
    if (ctx.inCombat?.(actor)) return report;
    if (Object.keys(plan.update).length && typeof actor.update === "function") {
      await actor.update(plan.update);
      report.updated = Object.keys(plan.update);
    }
    if (plan.create.length && typeof actor.createEmbeddedDocuments === "function") {
      await actor.createEmbeddedDocuments("Item", plan.create);
      report.created = plan.create.map((item) => `${item.type}:${item.name}`);
    }
    if (plan.patch.length && typeof actor.updateEmbeddedDocuments === "function") {
      await actor.updateEmbeddedDocuments("Item", plan.patch);
      report.patched = plan.patch.map((row) => row._id);
    }
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  }
  return report;
}

/** Valid slug sets from the running PF2e system, or undefined when not available. */
export function pf2eSlugSets(config = globalThis.CONFIG?.PF2E) {
  const keys = (obj) => (obj && typeof obj === "object" ? new Set(Object.keys(obj)) : undefined);
  return {
    creatureTraits: keys(config?.creatureTraits),
    hazardTraits: keys(config?.hazardTraits),
    languages: keys(config?.languages),
    immunityTypes: keys(config?.immunityTypes),
    resistanceTypes: keys(config?.resistanceTypes),
    weaknessTypes: keys(config?.weaknessTypes),
    senses: keys(config?.senses),
  };
}