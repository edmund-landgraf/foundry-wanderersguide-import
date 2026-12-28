import { safeHttpOrigin } from "./index.mjs";

const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg" };
const FLAG = "amba-bridge";

function pickerClass(FilePicker) {
  return FilePicker ?? globalThis.foundry?.applications?.apps?.FilePicker?.implementation;
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Foundry creates one folder level per call, so walk worlds, amba, module id, then art or tokens. */
export async function ensureDir(FP, path) {
  const parts = String(path ?? "").split(/[\\/]+/).filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    try {
      await FP.createDirectory("data", current, { notify: false });
    } catch (err) {
      console.debug("amba-bridge | art createDirectory", current, err?.message ?? err);
    }
  }
}

/** Foundry 14.371 reads the uploader from the session cookie before it parses the form. An empty session is "User []". */
export function uploadUserBody(game) {
  const user = game?.user ?? globalThis.game?.user;
  const userId = typeof user?.id === "string" ? user.id : "";
  return userId ? { userId } : {};
}

export function anonymousUploadError(message) {
  return typeof message === "string" && /User \[[^\]]*\] does not have permission to upload files/.test(message);
}

async function postUpload(dir, file, body) {
  const fetchImpl = globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;
  const route = globalThis.foundry?.utils?.getRoute?.("upload") ?? "/upload";
  const fd = new FormData();
  fd.set("source", "data");
  fd.set("target", dir);
  fd.set("upload", file, file.name);
  for (const [key, value] of Object.entries(body)) fd.set(key, value);
  const response = await fetchImpl(route, { method: "POST", body: fd, credentials: "include" });
  const text = await response.text();
  try {
    const json = JSON.parse(text);
    if (!response.ok || json?.error || json?.status === "error") {
      const message = json?.error || json?.message || `HTTP ${response.status}`;
      return { status: "error", message: String(message) };
    }
    return json;
  } catch {
    return { status: "error", message: text?.slice(0, 180) || `HTTP ${response.status}` };
  }
}

/** Reuse a file already in the world. Browse goes over the socket, so it still works when an upload POST has no session. */
export async function existingDataFile(FP, dir, name) {
  if (typeof FP?.browse !== "function" || typeof name !== "string" || !name) return null;
  try {
    const listing = await FP.browse("data", dir);
    const files = Array.isArray(listing?.files) ? listing.files : [];
    const hit = files.find((entry) => typeof entry === "string" && (entry === `${dir}/${name}` || entry.endsWith(`/${name}`)));
    return hit ?? null;
  } catch {
    return null;
  }
}

/**
 * Upload into the world data folder.
 * A live Foundry client posts with the session cookie first. FilePicker.upload always toasts
 * a server error, even when notify is false, and Foundry 14.371 ignores a form user id.
 */
export async function uploadToData(FP, dir, file, game) {
  const body = uploadUserBody(game);
  const liveSession = typeof (game?.user?.id ?? globalThis.game?.user?.id) === "string";
  let posted = null;
  if (liveSession) {
    try {
      posted = await postUpload(dir, file, body);
    } catch (err) {
      posted = { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
    if (posted?.path && posted.status !== "error") return posted;
    if (anonymousUploadError(posted?.message)) {
      return { status: "error", message: `${posted.message} Reload Foundry and publish again.` };
    }
  }
  let uploaded = null;
  if (typeof FP?.upload === "function") {
    try {
      uploaded = await FP.upload("data", dir, file, body, { notify: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.debug("amba-bridge | FilePicker.upload", message);
      uploaded = { status: "error", message };
    }
  }
  const path = typeof uploaded?.path === "string" ? uploaded.path : "";
  if (path && !/^https?:/i.test(path) && uploaded.status !== "error") return uploaded;
  // FilePicker returns false when the client or the server rejects the upload.
  // An object with no path is a caller-side miss; leave that alone.
  if (uploaded !== false && uploaded != null && uploaded.status !== "error") return uploaded;
  if (!posted) {
    try {
      posted = await postUpload(dir, file, body);
    } catch (err) {
      posted = { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
  }
  if (posted?.path && posted.status !== "error") return posted;
  const message = (uploaded && uploaded !== false && uploaded.message) || (uploaded === false ? "Foundry rejected the upload" : "") || posted?.message || "Foundry rejected the upload";
  return { status: "error", message };
}

function usableImagePath(src) {
  return typeof src === "string" && src.length > 0 && /\.[a-z0-9]+$/i.test(src);
}

export function normalizeArtName(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const unlockByBase = new Map();

/** Clear the cached session when a protected request rejects the cookie. */
export function invalidatePf2ArtUnlock(baseUrl) {
  const base = safeHttpOrigin(baseUrl);
  if (base) unlockByBase.delete(base);
}

/** Cache only successful unlocks. Failed passwords and expired cookies must be retryable. */
export async function unlockPf2Art(baseUrl, password, fetchImpl = globalThis.fetch) {
  const base = safeHttpOrigin(baseUrl);
  if (!base) return { at: Date.now(), ok: false, status: "bad-url", fresh: true };
  const cached = unlockByBase.get(base);
  if (cached?.promise) return cached.promise;
  if (cached?.ok && Date.now() - cached.at < 60 * 60 * 1000) return { ...cached, fresh: false };
  const promise = Promise.resolve().then(async () => {
    try {
      const res = await fetchImpl(`${base}/api/art/unlock`, {
        method: "POST",
        credentials: "include",
        redirect: "error",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ password: password ?? "" }),
        signal: AbortSignal.timeout(15000),
      });
      return { at: Date.now(), ok: res.ok, status: res.status, fresh: true };
    } catch {
      // Do not expose a password or request body in diagnostics.
      return { at: Date.now(), ok: false, status: "network/CORS", fresh: true };
    }
  });
  unlockByBase.set(base, { promise });
  const state = await promise;
  if (unlockByBase.get(base)?.promise === promise) {
    if (state.ok) unlockByBase.set(base, state);
    else unlockByBase.delete(base);
  }
  return state;
}

export async function findPf2Monster(baseUrl, name, level, fetchImpl = globalThis.fetch) {
  const base = safeHttpOrigin(baseUrl);
  if (!base) return null;
  const url = new URL("/api/monsters", base);
  url.searchParams.set("gameSystem", "PF2");
  url.searchParams.set("name", name);
  url.searchParams.set("limit", "20");
  url.searchParams.set("sortBy", "Name");
  const res = await fetchImpl(url, { credentials: "include", signal: AbortSignal.timeout(15000) });
  if (!res.ok) return null;
  const data = await res.json();
  const rows = data?.rows ?? data?.monsters ?? [];
  const want = normalizeArtName(name);
  const matches = rows.filter((row) => normalizeArtName(row.Name ?? row.name) === want);
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const la = Number(a.Level ?? a.level);
    const lb = Number(b.Level ?? b.level);
    if (level == null) return 0;
    return Math.abs(la - level) - Math.abs(lb - level);
  });
  const row = matches[0];
  const id = row.MonsterId ?? row.monsterId ?? row.id;
  return id == null ? null : { monsterId: id, name: row.Name ?? row.name };
}

async function uploadBuffer(FP, dir, name, buf, type) {
  await ensureDir(FP, dir);
  const file = new File([buf], name, { type });
  const up = await uploadToData(FP, dir, file, globalThis.game);
  const path = typeof up?.path === "string" ? up.path : "";
  if (!up || up.status === "error" || !usableImagePath(path)) {
    console.warn(`amba-bridge | art upload to ${dir} failed. The GM needs the "Upload files" permission.`, up);
    return null;
  }
  return path;
}

/** Canon art is /api/monsters/:id/image. A negative id is a custom creature at /api/user-monsters/:id/image. */
export function monsterArtPath(monsterId, thumb = false) {
  const id = Number(monsterId);
  const base = id < 0 ? `/api/user-monsters/${-id}/image` : `/api/monsters/${id}/image`;
  return thumb ? `${base}/thumb` : base;
}

async function fetchArtBytes(baseUrl, path, fetchImpl) {
  const base = safeHttpOrigin(baseUrl);
  if (!base || typeof path !== "string" || !path.startsWith("/") || path.includes("..")) return null;
  const res = await fetchImpl(`${base}${path}`, {
    credentials: "include",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return null;
  const type = (res.headers.get("Content-Type") || "image/png").split(";")[0].trim();
  const ext = EXT[type];
  if (!ext) return null;
  return { buf: await res.arrayBuffer(), type, ext };
}

/**
 * Portrait, thumbnail, or a letter token. Returns null when the GM cannot upload; caller keeps the default image.
 */
export async function resolveTokenTexture({ mode, name, monsterId, portrait, imageHash, thumbnail, prev, currentSrc, dir, worldDir, FilePicker }) {
  const FP = pickerClass(FilePicker);
  if (!FP?.upload) return null;
  if (mode === "thumbnail" && thumbnail?.imageHash && usableImagePath(thumbnail.img)) {
    return { src: thumbnail.img, key: `thumb:${thumbnail.imageHash}` };
  }
  if (mode === "portrait" && imageHash && usableImagePath(portrait)) {
    const key = `portrait:${imageHash}`;
    if (prev?.tokenKey === key && prev?.tokenSrc && currentSrc === prev.tokenSrc) return { src: prev.tokenSrc, key };
    return { src: portrait, key };
  }
  if (prev?.tokenSrc && currentSrc === prev.tokenSrc && String(prev.tokenKey ?? "").startsWith("letter:")) {
    return { src: prev.tokenSrc, key: prev.tokenKey };
  }
  const label = String(name ?? "?")
    .split(/\s+/)
    .map((word) => word[0] ?? "")
    .join("")
    .slice(0, 3)
    .toUpperCase() || "?";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" rx="28" fill="#3d2b1f"/><text x="128" y="154" text-anchor="middle" font-size="84" fill="#f4e4c4" font-family="sans-serif">${label}</text></svg>`;
  const hash = (await sha256Hex(new TextEncoder().encode(svg))).slice(0, 8);
  const key = `letter:${hash}`;
  if (prev?.tokenKey === key && prev?.tokenSrc && currentSrc === prev.tokenSrc) return { src: prev.tokenSrc, key };
  const src = await uploadBuffer(FP, `${dir}/tokens`, `${monsterId ?? "custom"}-${hash}.svg`, new TextEncoder().encode(svg), "image/svg+xml");
  return src ? { src, key } : null;
}

/**
 * Portrait from PF2 Search, then an AMBA image, then a letter token.
 * Unlock runs once per base URL; the pf2_art cookie lasts 12 hours.
 */
export async function importCreatureArt({
  baseUrl,
  password,
  name,
  level,
  monsterId,
  ambaImageUrl,
  moduleId,
  worldId,
  prev,
  currentImg,
  currentTokenSrc,
  FilePicker,
  fetchImpl = globalThis.fetch,
}) {
  const FP = pickerClass(FilePicker);
  if (!FP?.upload || !worldId || !moduleId) return null;
  const worldDir = `worlds/${worldId}`;
  const dir = `${worldDir}/amba/${moduleId}`;
  const flags = { ...(prev ?? {}) };
  const base = safeHttpOrigin(baseUrl);
  let warning;
  let pf2Unreachable = false;
  if (base) {
    const unlocked = await unlockPf2Art(base, password, fetchImpl);
    if (!unlocked.ok && unlocked.fresh) warning = `Art unlock failed at ${base}: ${unlocked.status}`;
    // #529: PF2 Search could not be reached at all, so later PF2 requests would only fail again.
    pf2Unreachable = unlocked.status === "network/CORS";
  }
  const noteFailure = (source, err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.debug(`amba-bridge | ${source} art request failed`, message);
    if (!warning) warning = `${source} art request failed: ${message}`;
  };
  const letter = async (monsterId) => {
    const token = await resolveTokenTexture({
      mode: "letter",
      name,
      monsterId: monsterId ?? "custom",
      prev: flags,
      currentSrc: currentTokenSrc,
      dir,
      worldDir,
      FilePicker: FP,
    });
    return token ? { tokenSrc: token.src, tokenKey: token.key, ...(warning ? { warning } : {}) } : warning ? { warning } : null;
  };

  let letterId = "custom";
  const knownId = Number(monsterId);
  const known = Number.isFinite(knownId) && knownId !== 0 ? { monsterId: knownId } : null;
  if (base && !pf2Unreachable && (known || name)) {
    let monster = known;
    if (!monster) {
      try {
        monster = await findPf2Monster(base, name, level, fetchImpl);
      } catch (err) {
        // A rejected fetch (network/CORS) must fall through to AMBA art or a letter token.
        noteFailure("PF2 Search", err);
        monster = null;
      }
    }
    if (monster) {
      letterId = monster.monsterId;
      let portrait = null;
      try {
        portrait = await fetchArtBytes(base, monsterArtPath(monster.monsterId), fetchImpl);
      } catch (err) {
        noteFailure("PF2 Search", err);
      }
      if (portrait) {
      const imageHash = await sha256Hex(portrait.buf);
      const fileName = `${monster.monsterId}-${imageHash.slice(0, 8)}.${portrait.ext}`;
      if (flags.imageHash === imageHash && currentImg?.endsWith(`${dir}/art/${fileName}`) && currentTokenSrc?.endsWith(fileName)) {
        return { img: currentImg, imageHash, tokenSrc: flags.tokenSrc, tokenKey: flags.tokenKey, unchanged: true, ...(warning ? { warning } : {}) };
      }
      const img = await uploadBuffer(FP, `${dir}/art`, fileName, portrait.buf, portrait.type);
      if (img) {
      const token = await resolveTokenTexture({
        mode: "portrait",
        name,
        monsterId: monster.monsterId,
        portrait: img,
        imageHash,
        prev: flags,
        currentSrc: currentTokenSrc,
        dir,
        worldDir,
        FilePicker: FP,
      });
      const tokenSrc = usableImagePath(token?.src) ? token.src : usableImagePath(img) ? img : undefined;
      return {
        ...(usableImagePath(img) ? { img } : {}),
        imageHash,
        ...(tokenSrc ? { tokenSrc, tokenKey: token?.key ?? `portrait:${imageHash}` } : {}),
        ...(warning ? { warning } : {}),
      };
      }
      }
    }
  }

  if (ambaImageUrl) {
    let res = null;
    let buf = null;
    let type = "image/png";
    try {
      res = await fetchImpl(ambaImageUrl, { signal: AbortSignal.timeout(30000) });
      if (res.ok) {
        type = (res.headers.get("Content-Type") || "image/png").split(";")[0].trim();
        buf = await res.arrayBuffer();
      }
    } catch (err) {
      // An unreachable or CORS-blocked AMBA image still falls back to a letter token.
      noteFailure("AMBA", err);
      res = null;
    }
    if (res?.ok && buf) {
      const ext = EXT[type] ?? "png";
      const imageHash = await sha256Hex(buf);
      const fileName = `custom-${imageHash.slice(0, 8)}.${ext}`;
      const img = await uploadBuffer(FP, `${dir}/art`, fileName, buf, type);
      if (img) {
        const token = await resolveTokenTexture({ mode: "portrait", name, portrait: img, imageHash, prev: flags, currentSrc: currentTokenSrc, dir, worldDir, FilePicker: FP });
        return { img, imageHash, tokenSrc: token?.src, tokenKey: token?.key, ...(warning ? { warning } : {}) };
      }
    }
  }
  return letter(letterId);
}

export { FLAG as ART_FLAG };

