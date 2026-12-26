const FLAG_SCOPE = "amba-bridge";

/**
 * Act table-of-contents journals (#437) and GM room-reminder blocks (#438).
 * Both are written by Bridge at publish time and rewritten identically on republish,
 * so copies never stack.
 */

export const ACT_TOC_KIND = "act-toc";
export const ROOM_REMINDER_CLASS = "amba-room-reminder";

function contents(collection) {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  return collection.contents ?? Array.from(collection);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeHtml(value) {
  return String(value ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function pageContent(page) {
  if (typeof page?.text === "string") return page.text;
  return typeof page?.text?.content === "string" ? page.text.content : "";
}

function isTextPage(page) {
  return (page?.type ?? "text") === "text";
}

// ---------------------------------------------------------------- #438 room reminder

const REMINDER_BLOCK = /<aside class="gm-note amba-room-reminder">[\s\S]*?<\/aside>\s*/g;

/** Remove reminder blocks written by an earlier publish, so a rewrite never stacks them. */
export function stripRoomReminder(html) {
  return String(html ?? "").replace(REMINDER_BLOCK, "");
}

/**
 * Short GM reminder for one room: room name, map pin label, and where the GM notes are.
 * Deterministic: the same pin always produces the same block.
 */
export function roomReminderHtml(candidate, roomName, mentionGmJournal) {
  const room = String(roomName ?? candidate?.pin?.linkedTitle ?? candidate?.title ?? "").trim();
  const label = String(candidate?.pin?.label ?? "").trim();
  const pin = label && label !== room ? ` (map pin ${escapeHtml(label)})` : "";
  const gm = mentionGmJournal ? " GM notes for this room are in its private (GM) journal." : "";
  return `<aside class="gm-note amba-room-reminder"><p><strong>Room reminder:</strong> ${escapeHtml(room)}${pin}.${gm}</p></aside>`;
}

function withContent(page, content) {
  if (typeof page?.text === "string") return { ...page, text: content };
  return { ...page, text: { ...(page?.text ?? {}), format: page?.text?.format ?? 1, content } };
}

function prependReminder(pages, reminder) {
  const index = pages.findIndex(isTextPage);
  if (index < 0) {
    const source = pages[0]?.flags?.[FLAG_SCOPE]?.source;
    pages.unshift({
      name: "Room Reminder",
      type: "text",
      text: { format: 1, content: reminder },
      flags: { [FLAG_SCOPE]: { pageKey: ROOM_REMINDER_CLASS, ...(source ? { source } : {}) } },
    });
    return;
  }
  pages[index] = withContent(pages[index], reminder + pageContent(pages[index]));
}

/**
 * playerPages / gmPages are the stamped pages upsertPinJournal is about to write.
 * The reminder goes at the top of the room journal's first text page when the room has
 * player pages. A room whose text is all GM-only gets it on its private GM journal instead,
 * so the block is never put where players could read it. Nothing is added when the pin
 * writes no journal content.
 */
export function applyRoomReminder(playerPages, gmPages, candidate, roomName) {
  const player = (playerPages ?? []).map((page) => isTextPage(page) ? withContent(page, stripRoomReminder(pageContent(page))) : page);
  const gm = (gmPages ?? []).map((page) => isTextPage(page) ? withContent(page, stripRoomReminder(pageContent(page))) : page);
  if (player.length) prependReminder(player, roomReminderHtml(candidate, roomName, gm.length > 0));
  else if (gm.length) prependReminder(gm, roomReminderHtml(candidate, roomName, false));
  return { playerPages: player, gmPages: gm };
}

// ---------------------------------------------------------------- #437 act table of contents

function folderIdOf(doc) {
  if (!doc?.folder) return undefined;
  return typeof doc.folder === "string" ? doc.folder : doc.folder.id;
}

function folderParentId(folder) {
  if (!folder?.folder) return undefined;
  return typeof folder.folder === "string" ? folder.folder : folder.folder.id;
}

function rootFolderName(env, folderId) {
  const folders = contents(env.game?.folders);
  const seen = new Set();
  let current = folders.find((row) => row.id === folderId);
  while (current && folderParentId(current) && !seen.has(current.id)) {
    seen.add(current.id);
    current = folders.find((row) => row.id === folderParentId(current));
  }
  return current?.name;
}

function sameModule(entry, moduleId) {
  const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
  return (!flags.origin || flags.origin === "amba") && (!flags.moduleId || flags.moduleId === moduleId);
}

/** The journal a linked room's map pin opens: its pin journal, else the encounter journal the note links. */
export function journalForRoom(env, roomId, moduleId) {
  const journals = contents(env.game?.journal);
  const pinJournal = journals.find((entry) => {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    return flags.kind === "map-pin-journal" && sameModule(entry, moduleId) &&
      (flags.ambaId === roomId || flags.sourceObjectId === roomId || flags.artifactId === roomId);
  });
  if (pinJournal) return pinJournal;
  for (const scene of contents(env.game?.scenes)) {
    for (const note of contents(scene?.notes)) {
      const flags = note?.flags?.[FLAG_SCOPE] ?? {};
      if (!note?.entryId || (flags.encounterId !== roomId && flags.ambaId !== roomId)) continue;
      const entry = journals.find((row) => row.id === note.entryId);
      if (entry && sameModule(entry, moduleId) && entry.flags?.[FLAG_SCOPE]?.kind !== "gm-journal") return entry;
    }
  }
  return undefined;
}

/** Rooms linked by AMBA map pins on scenes filed under this Act's scene folder. */
function liveRoomsInAct(env, actTitle, moduleId) {
  const journals = contents(env.game?.journal);
  const rooms = [];
  for (const scene of contents(env.game?.scenes)) {
    const sceneFlags = scene?.flags?.[FLAG_SCOPE] ?? {};
    if (sceneFlags.origin && sceneFlags.origin !== "amba") continue;
    if (moduleId && sceneFlags.moduleId && sceneFlags.moduleId !== moduleId) continue;
    if (rootFolderName(env, folderIdOf(scene)) !== actTitle) continue;
    for (const note of contents(scene?.notes)) {
      const flags = note?.flags?.[FLAG_SCOPE] ?? {};
      const roomId = flags.encounterId;
      if (!roomId || !note?.entryId || rooms.some((room) => room.id === roomId)) continue;
      const entry = journals.find((row) => row.id === note.entryId);
      if (!entry) continue;
      const label = String(note.text ?? "").trim();
      const title = String(entry.name ?? "").trim();
      const prefix = label && label !== title ? `${escapeHtml(label)}: ` : "";
      rooms.push({ id: roomId, li: `<li>${prefix}@UUID[JournalEntry.${entry.id}]{${escapeHtml(title)}}</li>` });
    }
  }
  return rooms;
}

const ROOM_ITEM = /<li>((?:(?!<\/li>)[\s\S])*?)\[\[AMBA_ROOM_JOURNAL:([^\]|]+)(?:\|([^\]]*))?\]\]((?:(?!<\/li>)[\s\S])*?)<\/li>/g;

/**
 * Build the TOC body. Manifest rooms become @UUID links to their room journals (plain
 * titles when the journal is missing). On a publish that is not the whole module, rooms
 * already listed in the live TOC that this manifest does not mention are kept while their
 * journal still exists, and linked rooms found on the Act's scenes are added.
 */
export function buildActTocHtml(candidate, env, existing) {
  const moduleId = candidate?.provenance?.moduleId;
  const page = (candidate.journalPages ?? [])[0] ?? {};
  const source = typeof page.text === "string" ? page.text : pageContent(page);
  const listed = new Set();
  const items = [];
  let heading = "";
  const head = source.match(/^([\s\S]*?)(?:<ul class="key-list">|<p>No linked room journals in this Act yet\.<\/p>)/);
  heading = head ? head[1] : source;
  for (const match of source.matchAll(ROOM_ITEM)) {
    const roomId = unescapeHtml(match[2]);
    listed.add(roomId);
    const entry = journalForRoom(env, roomId, moduleId);
    const title = match[3] || escapeHtml(entry?.name ?? roomId);
    const link = entry?.id ? `@UUID[JournalEntry.${entry.id}]{${title}}` : title;
    items.push({ id: roomId, li: `<li>${match[1]}${link}${match[4]}</li>` });
  }
  const scopeKind = env.manifest?.source?.scope?.kind;
  if (existing && scopeKind && scopeKind !== "module") {
    const liveHtml = contents(existing.pages).map(pageContent).join("");
    for (const match of liveHtml.matchAll(/<li>((?:(?!<\/li>)[\s\S])*?)<\/li>/g)) {
      const uuid = match[1].match(/@UUID\[JournalEntry\.([^\]]+)\]/);
      const entry = uuid ? contents(env.game?.journal).find((row) => row.id === uuid[1]) : undefined;
      if (!entry) continue;
      const flags = entry.flags?.[FLAG_SCOPE] ?? {};
      const roomId = flags.kind === "map-pin-journal" ? (flags.ambaId ?? flags.sourceObjectId) : undefined;
      if (!roomId || listed.has(roomId)) continue;
      listed.add(roomId);
      items.push({ id: roomId, li: `<li>${match[1]}</li>` });
    }
    const actTitle = candidate.folderPath?.[0];
    if (actTitle) {
      for (const room of liveRoomsInAct(env, actTitle, moduleId)) {
        if (listed.has(room.id)) continue;
        listed.add(room.id);
        items.push(room);
      }
    }
  }
  const body = items.length
    ? `<ul class="key-list">${items.map((item) => item.li).join("")}</ul>`
    : "<p>No linked room journals in this Act yet.</p>";
  return heading + body;
}

function privateOwnership(entry) {
  return { ...Object.fromEntries(Object.keys(entry?.ownership ?? {}).map((id) => [id, 0])), default: 0 };
}

function findActToc(env, candidate) {
  const moduleId = candidate?.provenance?.moduleId;
  return contents(env.game?.journal).find((entry) => {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    return flags.kind === ACT_TOC_KIND && flags.moduleId === moduleId && flags.ambaId === candidate.ambaId;
  });
}

/** Create or refresh the GM-only table-of-contents journal for one Act, in the Act folder. */
export async function upsertActToc(candidate, env, results, folderForPath) {
  const existing = findActToc(env, candidate);
  const html = buildActTocHtml(candidate, env, existing);
  const folder = typeof folderForPath === "function" && candidate.folderPath?.length
    ? await folderForPath(env, "JournalEntry", env.manifest, candidate.folderPath)
    : undefined;
  const page = (candidate.journalPages ?? [])[0] ?? {};
  const pageData = {
    name: page.name || "Table of Contents",
    type: "text",
    text: { format: 1, content: html },
    flags: { [FLAG_SCOPE]: { pageKey: candidate.ambaId, source: candidate.ambaId } },
    ownership: { default: 0 },
  };
  const entryFlags = {
    ...(existing?.flags ?? {}),
    [FLAG_SCOPE]: {
      ...(existing?.flags?.[FLAG_SCOPE] ?? {}),
      ...(candidate.provenance ?? {}),
      ambaId: candidate.ambaId,
      kind: ACT_TOC_KIND,
    },
  };
  if (existing) {
    await existing.update({
      name: candidate.title,
      ownership: privateOwnership(existing),
      flags: entryFlags,
      ...(folder?.id ? { folder: folder.id } : {}),
    });

    const live = contents(existing.pages);
    const managed = live.filter((row) =>
      row?.flags?.[FLAG_SCOPE]?.source === candidate.ambaId
      || row?.flags?.[FLAG_SCOPE]?.pageKey === candidate.ambaId
    );
    const duplicatePages = managed.slice(1);
    if (duplicatePages.length) {
      const ids = duplicatePages.map((row) => row.id ?? row._id).filter(Boolean);
      if (ids.length && typeof existing.deleteEmbeddedDocuments === "function") {
        await existing.deleteEmbeddedDocuments("JournalEntryPage", ids);
      } else {
        for (const row of duplicatePages) {
          if (typeof row.delete === "function") await row.delete();
        }
      }
    }

    // Only adopt a legacy untagged page with the exact TOC name. Never use the
    // first page as a fallback: it may be a GM-authored page and must not be
    // clobbered by a republish.
    const owned = managed[0]
      ?? live.filter((row) =>
        !Object.keys(row?.flags ?? {}).length
        && row.name === pageData.name
        && (row.type ?? "text") === "text"
      )[0];
    if (!owned) {
      if (typeof existing.createEmbeddedDocuments === "function") {
        await existing.createEmbeddedDocuments("JournalEntryPage", [pageData]);
      }
    } else if (pageContent(owned) !== html) {
      const id = owned.id ?? owned._id;
      if (id && typeof existing.updateEmbeddedDocuments === "function") {
        await existing.updateEmbeddedDocuments("JournalEntryPage", [{
          ...pageData, _id: id,
        }]);
      } else if (typeof owned.update === "function") {
        await owned.update(pageData);
      } else {
        owned.text = pageData.text;
        owned.flags = pageData.flags;
      }
    }
    results.journals.push({ id: existing.id, candidateId: candidate.id, action: "updated" });
    return existing;
  }

  const JournalEntry = env.JournalEntry;
  let entry;
  // v14 may retain pages passed to create and also create an automatic blank
  // page. Create empty, then write exactly one embedded page.
  if (typeof JournalEntry?.create !== "function") throw new Error("JournalEntry API unavailable");
  entry = await JournalEntry.create({
    name: candidate.title,
    pages: [],
    ownership: { default: 0 },
    ...(folder?.id ? { folder: folder.id } : {}),
    flags: entryFlags,
  });
  if (entry?.createEmbeddedDocuments) {
    await entry.createEmbeddedDocuments("JournalEntryPage", [pageData]);
  } else if (entry?.pages) {
    // Plain test doubles and older hosts may only retain create payload pages.
    entry.pages.push(pageData);
  }
  results.journals.push({ id: entry.id, candidateId: candidate.id, action: "created" });
  return entry;
}
