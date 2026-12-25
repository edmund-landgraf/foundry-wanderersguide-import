// Wanderer's Guide content-source helpers for ancestry lookup and import diagnostics.
// Core ancestries (Human, Leshy, and the other Common ancestries) live in Common Core.
// The character sheet always includes that book. API create-character defaults to
// Player Core, GM Core, and Monster Core ([1, 8, 7]) and does not persist Common Core.

/** Common Core. Remaster core ancestries use this content_source_id. */
export const COMMON_CORE_SOURCE_ID = 3;

/** Books written by WGUI API create-character when the caller does not set books. */
export const DEFAULT_API_BOOKS = Object.freeze([1, 8, 7]);

export function enabledBookIds(character) {
  const enabled = character?.content_sources?.enabled;
  return Array.isArray(enabled) ? enabled.filter((id) => typeof id === "number") : [];
}

/** Catalog filter for ancestry (and background) reads. Always includes Common Core. */
export function booksForAncestryLookup(enabled) {
  const ids = Array.isArray(enabled) ? enabled.filter((id) => typeof id === "number") : [];
  return [...new Set([COMMON_CORE_SOURCE_ID, ...ids])];
}

export function hasEnabledBooks(character) {
  return Array.isArray(character?.content_sources?.enabled);
}

/**
 * Import warnings for a WG character that never received an ancestry.
 * When enabled books omit Common Core, name that gap: API ancestry lookup
 * against [1, 8, 7] returns no options, while the web UI can still set Human.
 */
export function missingAncestryWarnings(character) {
  if (character?.details?.ancestry?.name) return [];
  const books = enabledBookIds(character);
  if (hasEnabledBooks(character) && !books.includes(COMMON_CORE_SOURCE_ID)) {
    return [
      "This Wanderer's Guide character has no ancestry. Core ancestries such as Human use Common Core (content source 3), which is not in the character's enabled books. The Wanderer's Guide sheet includes Common Core automatically; an API ancestry lookup that uses only the enabled books returns no options.",
    ];
  }
  return ["This Wanderer's Guide character has no ancestry."];
}
