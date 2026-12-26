/** foundry-pf2-import 0.1.5 added manifest `items` (Player Purchases folders and custom items). */
export const MIN_PF2_IMPORT_VERSION = "0.1.5";
/** Actors folder that holds one loot actor per Wanderer's Guide shop. */
export const SHOP_LOOT_ACTOR_FOLDER = "Wanderer's Guide Shops";
const FLAG_SCOPE = "amba-bridge";

function versionParts(value) {
  return String(value ?? "").split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
}

/** True when `version` is older than `minimum` (numeric major.minor.patch). */
export function isOlderVersion(version, minimum = MIN_PF2_IMPORT_VERSION) {
  const a = versionParts(version);
  const b = versionParts(minimum);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

/** Import a WGUI shop manifest through foundry-pf2-import. Does not place tokens or use a scene. */
export async function importShopManifest(manifest, gameLike = globalThis.game) {
  if (gameLike?.user && gameLike.user.isGM === false) throw new Error("GM only");
  if (manifest?.lootActor === "delete") return deleteShopLootActor(manifest, gameLike);
  const mod = gameLike?.modules?.get?.("foundry-pf2-import");
  const api = mod?.api;
  if (!mod || mod.active === false || typeof api?.importManifest !== "function") {
    throw new Error("foundry-pf2-import is not active in this world. Enable foundry-pf2-import to push shop items.");
  }
  if (mod.version && isOlderVersion(mod.version)) {
    throw new Error(`foundry-pf2-import ${mod.version} is too old to import shop items. Update it to ${MIN_PF2_IMPORT_VERSION} or newer.`);
  }
  const result = await api.importManifest(manifest, { place: false });
  // Builds without item import return no `folder` key at all (0.1.5+ always sets folder, even to null).
  if (result && typeof result === "object" && result.ok !== false && !("folder" in result)) {
    return { ok: false, errors: [`foundry-pf2-import is too old to import shop items. Update it to ${MIN_PF2_IMPORT_VERSION} or newer.`] };
  }
  const importedAny = (result?.items ?? []).some((row) => row?.itemId);
  if (manifest?.lootActor === "upsert" && (result?.ok !== false || importedAny)) {
    const actor = await upsertShopLootActor(manifest, result, gameLike);
    const heldErrors = Array.isArray(actor?.errors) ? actor.errors : [];
    const { errors: _dropped, ...actorCard } = actor ?? {};
    return {
      ...result,
      ...(heldErrors.length ? { ok: false, errors: [...(result?.errors ?? []), ...heldErrors] } : {}),
      actor: actorCard,
    };
  }
  return result;
}

function collectionRows(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (Array.isArray(value.contents)) return value.contents;
  if (typeof value.filter === "function") return value.filter(() => true);
  return [];
}

function shopActorKey(manifest) {
  const explicit = String(manifest?.shopKey ?? "").trim();
  if (explicit) return explicit;
  return String(manifest?.encounterId ?? "").trim();
}

function findShopLootActor(gameLike, key) {
  if (!key) return null;
  return collectionRows(gameLike?.actors).find((actor) => actor?.type === "loot" && actor?.flags?.[FLAG_SCOPE]?.shopKey === key) ?? null;
}

async function ensureShopActorFolder(gameLike) {
  const name = SHOP_LOOT_ACTOR_FOLDER;
  const existing = collectionRows(gameLike?.folders).find((folder) => folder?.type === "Actor" && folder?.name === name);
  if (existing) return existing;
  const FolderClass = gameLike?.Folder ?? globalThis.Folder;
  if (typeof FolderClass?.create !== "function") throw new Error("Foundry Folder API is unavailable for the shop loot folder");
  return FolderClass.create({ name, type: "Actor" });
}

function manifestQty(row, manifest) {
  const hit = (manifest?.items ?? []).find((item) => {
    if (row?.custom) return item?.custom === true && item?.name === row?.name;
    return item?.pack === row?.pack && item?.slug === row?.slug;
  });
  const qty = Number(hit?.qty);
  return Number.isInteger(qty) && qty > 0 ? qty : null;
}

function lootItemCopies(imported, manifest, gameLike) {
  return imported.flatMap((row) => {
    const source = gameLike?.items?.get?.(row.itemId);
    if (!source || source.type === "kit") return [];
    const data = typeof source.toObject === "function" ? source.toObject() : { ...source };
    delete data._id;
    delete data.folder;
    const qty = manifestQty(row, manifest);
    if (qty) data.system = { ...(data.system ?? {}), quantity: qty };
    return [data];
  });
}

/** One rejected item must not drop the rest of the shop inventory. */
async function placeLootCopies(actor, rows) {
  if (!rows.length) return 0;
  try {
    await actor.createEmbeddedDocuments("Item", rows);
    return rows.length;
  } catch (err) {
    if (rows.length === 1) throw err;
    let placed = 0;
    const failures = [];
    for (const row of rows) {
      try {
        await actor.createEmbeddedDocuments("Item", [row]);
        placed += 1;
      } catch (itemErr) {
        failures.push(`${row?.name ?? "item"}: ${itemErr?.message ?? itemErr}`);
      }
    }
    if (failures.length) {
      const error = new Error(failures.slice(0, 8).join("; "));
      error.placed = placed;
      throw error;
    }
    return placed;
  }
}

/** One loot actor per shop, under Actors / Wanderer's Guide Shops. A later push replaces its inventory. */
export async function upsertShopLootActor(manifest, result, gameLike = globalThis.game) {
  const key = shopActorKey(manifest);
  if (!key) throw new Error("Shop loot actor needs a shop id");
  const name = String(manifest?.title ?? "").trim() || "Shop";
  const folder = await ensureShopActorFolder(gameLike);
  const imported = (result?.items ?? []).filter((row) => row?.itemId && gameLike?.items?.get?.(row.itemId));
  let actor = findShopLootActor(gameLike, key);
  const action = actor ? "updated" : "created";
  if (!actor) {
    const ActorClass = gameLike?.Actor ?? globalThis.Actor;
    if (typeof ActorClass?.create !== "function") throw new Error("Foundry Actor API is unavailable for shop loot actor");
    actor = await ActorClass.create({
      name,
      type: "loot",
      folder: folder?.id ?? null,
      flags: { [FLAG_SCOPE]: { source: "wgui-shop-loot", shopKey: key, ambaModuleId: String(manifest?.ambaModuleId ?? "wgui-shop") } },
      prototypeToken: { name, actorLink: true },
    });
  } else if (typeof actor.update === "function") {
    await actor.update({ name, folder: folder?.id ?? null });
  }
  if (typeof actor.createEmbeddedDocuments !== "function") throw new Error("Loot actor item API is unavailable");
  const existingIds = collectionRows(actor.items).map((item) => item?.id).filter(Boolean);
  if (existingIds.length && typeof actor.deleteEmbeddedDocuments === "function") {
    await actor.deleteEmbeddedDocuments("Item", existingIds);
  }
  const rows = lootItemCopies(imported, manifest, gameLike);
  let held = 0;
  if (rows.length) {
    try {
      held = await placeLootCopies(actor, rows);
    } catch (err) {
      held = Number(err?.placed) || 0;
      if (!held) throw err;
      return { id: actor.id ?? null, name: actor.name ?? name, action, items: held, errors: [String(err?.message ?? err)] };
    }
  }
  return { id: actor.id ?? null, name: actor.name ?? name, action, items: held };
}

export async function deleteShopLootActor(manifest, gameLike = globalThis.game) {
  if (gameLike?.user && gameLike.user.isGM === false) throw new Error("GM only");
  const actor = findShopLootActor(gameLike, shopActorKey(manifest));
  if (!actor) return { ok: true, actor: { action: "missing" } };
  if (typeof actor.delete !== "function") throw new Error("Foundry Actor API is unavailable to delete the shop loot actor");
  const id = actor.id ?? null;
  const name = actor.name ?? null;
  await actor.delete();
  return { ok: true, actor: { id, name, action: "deleted" } };
}
