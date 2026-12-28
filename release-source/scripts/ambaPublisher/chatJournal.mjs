import { snapshotJournalHtml } from "./artifactSnapshot.mjs";

const scope = "amba-bridge";

function rows(collection) {
  return collection?.contents ?? collection ?? [];
}

function single(collection, matches) {
  const found = rows(collection).filter(matches);
  if (found.length > 1) throw new Error("Ambiguous AMBA chat journal destination");
  return found[0];
}

async function folder(env, parent, key, name) {
  const expectedParent = parent?.id ?? null;
  const byKey = row => row.type === "JournalEntry"
    && row.flags?.[scope]?.snapshotFolder === key;
  const found = single(env.game.folders, row => byKey(row) && (row.folder ?? null) === expectedParent);
  if (found) {
    if (found.name !== name) await found.update({ name });
    return found;
  }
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
  if (!created) throw new Error("Could not create chat journal folder");
  return created;
}

let tail = Promise.resolve();

export function saveChatSnapshot(push, env = {}) {
  const work = tail.then(() => writeChatSnapshot(push, { ...env, game: env.game ?? globalThis.game }));
  tail = work.catch(() => {});
  return work;
}

async function writeChatSnapshot(push, env) {
  const { game } = env;
  if (!game?.user?.isGM) throw new Error("Only a GM can publish chat journal entries");
  const source = push?.source ?? {};
  const moduleId = String(source.moduleId ?? push?.moduleId ?? "unassigned");
  const actId = typeof source.actId === "string" && source.actId ? source.actId : "unassigned";
  const actTitle = String(source.actTitle ?? "").trim() || "Unassigned";
  const pushId = String(push?.id ?? "").trim();
  if (!pushId || !push?.createdAt || !push?.title) throw new Error("Invalid chat journal snapshot");

  const existing = single(game.journal, entry => {
    const flags = entry.flags?.[scope];
    return flags?.kind === "chat-snapshot"
      && flags.moduleId === moduleId
      && flags.pushId === pushId;
  });
  if (existing) return existing;

  const root = await folder(env, null, "root", "Player Journal");
  const chatRoot = await folder(env, root, "chat-journal", "Chat Journal");
  const target = await folder(env, chatRoot, "chat-journal:" + moduleId + ":" + actId, actTitle);
  const page = {
    name: push.title, type: "text", title: { show: false },
    text: { format: 1, content: snapshotJournalHtml(push, game) },
    flags: { [scope]: { kind: "chat-snapshot-page", moduleId, pushId } },
  };
  const flags = {
    kind: "chat-snapshot",
    moduleId,
    pushId,
    publishedAt: push.createdAt,
    ...(source.actId ? { actId: source.actId } : {}),
    ...(source.actTitle ? { actTitle: source.actTitle } : {}),
    ...(source.containerId ? { containerId: source.containerId } : {}),
    ...(source.containerTitle ? { containerTitle: source.containerTitle } : {}),
  };
  const JournalEntry = env.JournalEntry ?? globalThis.JournalEntry;
  const entry = await JournalEntry.create({
    name: push.title,
    folder: target.id,
    ownership: { default: 2 },
    flags: { [scope]: flags },
    pages: [page],
  });
  if (!entry) throw new Error("Could not create chat journal entry");
  return entry;
}
