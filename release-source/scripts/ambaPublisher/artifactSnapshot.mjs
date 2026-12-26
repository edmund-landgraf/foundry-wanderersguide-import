import { readAloudChatHtml } from "./chatPush.mjs";
import { sanitizeJournalHtml } from "./journalText.mjs";

const scope = "amba-bridge";
const categories = new Map([
  ["clue", "Clues"], ["map", "Maps"], ["handout", "Handouts"],
  ["trap", "Traps"], ["hazard", "Hazards"], ["challenge", "Challenges"],
  ["letter", "Handouts"], ["treasure", "Treasures"], ["item", "Items"],
  ["monster_block", "Monsters"],
]);

function rowsMatching(collection, matches) {
  return (collection?.contents ?? collection ?? []).filter(matches);
}

function single(collection, matches) {
  const rows = rowsMatching(collection, matches);
  if (rows.length > 1) throw new Error("Ambiguous AMBA player journal destination");
  return rows[0];
}

async function deleteDuplicateEntries(entries) {
  for (const entry of entries) {
    if (typeof entry?.delete === "function") await entry.delete();
  }
}

async function deleteDuplicatePages(entry, pages) {
  const ids = pages.map(page => page?.id).filter(Boolean);
  if (!ids.length) return;
  if (typeof entry?.deleteEmbeddedDocuments === "function") {
    await entry.deleteEmbeddedDocuments("JournalEntryPage", ids);
    return;
  }
  for (const page of pages) {
    if (typeof page?.delete === "function") await page.delete();
  }
}

async function folder(env, parent, key, name) {
  const expectedParent = parent?.id ?? null;
  const byKey = row => row.type === "JournalEntry"
    && row.flags?.[scope]?.snapshotFolder === key;
  const found = single(env.game.folders, row => byKey(row)
    && (row.folder ?? null) === expectedParent);
  if (found) {
    if (found.name !== name) await found.update({ name });
    return found;
  }
  // Repair a uniquely misplaced AMBA folder instead of creating a duplicate tree.
  const misplaced = single(env.game.folders, byKey);
  if (misplaced) {
    await misplaced.update({ name, folder: expectedParent });
    return misplaced;
  }
  const Folder = env.Folder ?? globalThis.Folder;
  const created = await Folder.create({
    name, type: "JournalEntry", folder: expectedParent,
    flags: { [scope]: { snapshotFolder: key } },
  });
  if (!created) throw new Error("Could not create player journal folder");
  return created;
}

function legacySnapshotFolderIds(env) {
  return new Set(rowsMatching(env.game?.folders, row => {
    const key = row.flags?.[scope]?.snapshotFolder;
    return typeof key === "string" && (key === "module-artifacts" || key.startsWith("module-artifacts/"));
  }).map(row => row.id).filter(Boolean));
}

async function removeEmptyLegacyFolders(env) {
  const legacyIds = legacySnapshotFolderIds(env);
  if (!legacyIds.size) return;
  const journals = rowsMatching(env.game?.journal, () => true);
  const legacy = rowsMatching(env.game?.folders, row => legacyIds.has(row.id));
  const depth = row => {
    let value = 0;
    let parent = row?.folder;
    const seen = new Set();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      value += 1;
      parent = rowsMatching(env.game?.folders, candidate => candidate.id === parent)[0]?.folder;
    }
    return value;
  };
  // Delete children before parents; never touch folders containing any journal entry.
  legacy.sort((a, b) => depth(b) - depth(a));
  for (const row of legacy) {
    if (journals.some(entry => entry.folder === row.id)) continue;
    if (typeof row.delete === "function") await row.delete();
  }
}

function actFolderKey(actId) {
  return actId ? "act:" + actId : "unassigned";
}

// Chat and silent deliveries can arrive together. Serialize folder lookup + creation.
let tail = Promise.resolve();
export function saveArtifactSnapshot(push, env = {}) {
  const work = tail.then(() => writeSnapshot(push, { ...env, game: env.game ?? globalThis.game }));
  tail = work.catch(() => {});
  return work;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[character]));
}

function relatedJournalHtml(push, game) {
  const related = Array.isArray(push?.related) ? push.related : [];
  const links = related
    .filter(row => row && (row.kind === "artifact" || row.kind === "challenge")
      && typeof row.targetId === "string" && typeof row.title === "string")
    .map(row => {
      const target = (game?.journal?.contents ?? game?.journal ?? []).find(entry => {
        const flags = entry.flags?.[scope];
        return flags?.kind === "artifact-snapshot"
          && flags.moduleId === push.source?.moduleId
          && flags.artifactId === row.targetId;
      });
      const title = escapeHtml(row.title);
      return target?.id
        ? `<li><a class="content-link" draggable="true" data-uuid="JournalEntry.${escapeHtml(target.id)}"><i class="fas fa-book-open"></i>${title}</a></li>`
        : `<li>${title}</li>`;
    });
  if (!links.length) return "";
  return `<section class="amba-related-journals"><h3>Related journal entries</h3><ul>${links.join("")}</ul></section>`;
}

export function snapshotJournalHtml(push, game) {
  const documentHtml = typeof push?.html === "string" ? push.html.trim() : "";
  if (!documentHtml) {
    return '<div class="amba-snapshot">' + readAloudChatHtml(push.title, push.text, push.imageUrl, push.imageFirst)
      + relatedJournalHtml(push, game) + "</div>";
  }
  const src = typeof push.imageUrl === "string" ? push.imageUrl.trim() : "";
  const htmlHasImage = /<img\b/i.test(documentHtml);
  const image = src && !htmlHasImage
    ? `<a class="amba-chat-image-link" href="${src}"><img class="amba-chat-image" src="${src}" alt=""></a>`
    : "";
  const body = sanitizeJournalHtml(documentHtml);
  const ordered = push.imageFirst === true ? `${image}${body}` : `${body}${image}`;
  return `<div class="amba-snapshot amba-snapshot-document">${ordered}${relatedJournalHtml(push, game)}</div>`;
}

async function writeSnapshot(push, env) {
  const { game } = env;
  if (!game?.user?.isGM) throw new Error("Only a GM can publish player journal cards");
  const { moduleId, artifactId, actId, containerId, artifactType } = push.source ?? {};
  const category = categories.get(artifactType);
  if (!category || !moduleId || !artifactId || !push.title || !push.createdAt) {
    throw new Error("Invalid player journal snapshot");
  }
  const entryMatches = row => {
    const flags = row.flags?.[scope];
    return flags?.kind === "artifact-snapshot" && flags.moduleId === moduleId && flags.artifactId === artifactId;
  };
  let matchingEntries = rowsMatching(game.journal, entryMatches);
  let existing = matchingEntries[0];
  // Foundry v14 migrations and older bridge versions can drop entry flags. Recover
  // by the stable page marker before falling back to a unique legacy title match.
  if (!existing) {
    const pageMatches = row => (row.pages?.contents ?? row.pages ?? []).some(page => {
      const flags = page.flags?.[scope];
      return flags?.kind === "artifact-snapshot-page"
        && flags.moduleId === moduleId && flags.artifactId === artifactId;
    });
    matchingEntries = rowsMatching(game.journal, pageMatches);
    existing = matchingEntries[0];
  }
  // Duplicate AMBA entries are safe to remove; GM journals and unrelated entries
  // never match either stable snapshot identity.
  if (existing && matchingEntries.length > 1) {
    await deleteDuplicateEntries(matchingEntries.slice(1));
    matchingEntries = matchingEntries.slice(0, 1);
  }
  const previous = existing?.flags?.[scope];
  // A leased event can retry after a newer push has already succeeded.
  if (previous && (previous.pushId === push.id || previous.publishedAt > push.createdAt)) return existing;

  const root = await folder(env, null, "root", "Player Journal");
  const categoryFolder = await folder(env, root, "category:" + category, category);
  const actTitle = String(push.source?.actTitle ?? "").trim() || "Unassigned";
  const target = await folder(
    env,
    categoryFolder,
    "category:" + category + ":" + actFolderKey(actId),
    actTitle,
  );

  // A republish moves the matching entry out of the legacy Module Artifacts tree.
  // Once the last managed entry leaves, remove those empty legacy folders so the
  // old tree does not remain visible in the world.
  if (!existing) {
    const legacyIds = legacySnapshotFolderIds(env);
    existing = single(game.journal, row =>
      legacyIds.has(row.folder) && row.name === push.title);
  }
  await removeEmptyLegacyFolders(env);
  if (!existing) {
    existing = single(game.journal, row => row.folder === target.id && row.name === push.title);
  }
  const html = snapshotJournalHtml(push, game);
  const page = {
    name: push.title, type: "text", title: { show: false },
    text: { format: 1, content: html },
    flags: { [scope]: { kind: "artifact-snapshot-page", moduleId, artifactId } },
  };
  const data = {
    name: push.title, folder: target.id, ownership: { default: 2 },
    flags: { [scope]: {
      kind: "artifact-snapshot", moduleId, artifactId, artifactType,
      ...(actId ? { actId, actTitle } : {}),
      ...(containerId ? { containerId } : {}),
      pushId: push.id, publishedAt: push.createdAt,
    } },
  };
  if (!existing) {
    const JournalEntry = env.JournalEntry ?? globalThis.JournalEntry;
    const entry = await JournalEntry.create({ ...data, pages: [page] });
    if (!entry) throw new Error("Could not create player journal card");
    await removeEmptyLegacyFolders(env);
    return entry;
  }
  const pages = existing.pages?.contents ?? existing.pages ?? [];
  const marked = pages.filter(candidate => {
    const flags = candidate.flags?.[scope];
    return flags?.kind === "artifact-snapshot-page"
      && flags.moduleId === moduleId && flags.artifactId === artifactId;
  });
  const current = marked[0] ?? (pages.length === 1 ? pages[0] : undefined);
  if (marked.length > 1) await deleteDuplicatePages(existing, marked.slice(1));
  if (current) {
    await existing.updateEmbeddedDocuments("JournalEntryPage", [{ ...page, _id: current.id }]);
  } else if (!pages.length) {
    await existing.createEmbeddedDocuments("JournalEntryPage", [page]);
  } else {
    throw new Error("Could not identify the AMBA player journal page");
  }
  // Mark delivery complete only after the page has been written. Preserve
  // unrelated module flags and GM metadata on the existing journal entry.
  await existing.update({
    ...data,
    flags: { ...(existing.flags ?? {}), ...(data.flags ?? {}) },
  });
  await removeEmptyLegacyFolders(env);
  return existing;
}
