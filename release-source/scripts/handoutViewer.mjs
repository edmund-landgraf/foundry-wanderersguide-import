/**
 * Narrative / handout image viewer (#442).
 *
 * Detects Gambit's Image Viewer (or a compatible module API) on the GM client and
 * routes show/share through it when available. Any detection or API error falls
 * back to Foundry's native ImagePopout (v13/v14 `foundry.applications.apps.ImagePopout`,
 * then the legacy global `ImagePopout`).
 */

export const GAMBITS_IMAGE_VIEWER_ID = "gambitsImageViewer";
export const GAMBITS_IMAGE_VIEWER_IDS = Object.freeze([
  "gambitsImageViewer",
  "gambits-image-viewer",
]);

function moduleById(gameLike, id) {
  return gameLike?.modules?.get?.(id);
}

/**
 * True when Gambit's Image Viewer (or a kebab-id alias) is installed and enabled.
 * A missing module, inactive module, or throwing modules collection means "not active".
 */
export function gambitsImageViewerActive(gameLike = globalThis.game) {
  try {
    for (const id of GAMBITS_IMAGE_VIEWER_IDS) {
      const mod = moduleById(gameLike, id);
      if (mod && mod.active === true) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Compatible show/share API from the module entry, or a documented global.
 * Returns null when nothing callable is exposed.
 */
export function gambitsImageViewerApi(gameLike = globalThis.game, globals = globalThis) {
  try {
    for (const id of GAMBITS_IMAGE_VIEWER_IDS) {
      const mod = moduleById(gameLike, id);
      if (mod && mod.active === true && isHandoutApi(mod.api)) return mod.api;
    }
    for (const candidate of [globals.gambitsImageViewer, globals.GambitsImageViewer, globals.Giv]) {
      if (isHandoutApi(candidate)) return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

function isHandoutApi(api) {
  if (!api || typeof api !== "object") return false;
  return typeof pickShow(api) === "function" || typeof pickShare(api) === "function";
}

function pickShow(api) {
  if (!api) return null;
  for (const name of ["show", "showImage", "open", "display", "view"]) {
    if (typeof api[name] === "function") return api[name];
  }
  return null;
}

function pickShare(api) {
  if (!api) return null;
  for (const name of ["share", "shareImage", "showTo", "showToPlayers"]) {
    if (typeof api[name] === "function") return api[name];
  }
  return null;
}

/** Foundry v14 ImagePopout, then legacy global ImagePopout, or null. */
export function nativeImagePopout(foundryLike = globalThis.foundry, globals = globalThis) {
  const v14 = foundryLike?.applications?.apps?.ImagePopout;
  if (typeof v14 === "function") return v14;
  if (typeof globals.ImagePopout === "function") return globals.ImagePopout;
  return null;
}

export function nativeImagePopoutAvailable(foundryLike = globalThis.foundry, globals = globalThis) {
  return typeof nativeImagePopout(foundryLike, globals) === "function";
}

/**
 * Which viewer a Bridge popout will render in, plus whether Bridge should apply its
 * natural-size image fitting. Never throws.
 */
export function resolveNarrativeViewer(
  gameLike = globalThis.game,
  foundryLike = globalThis.foundry,
  globals = globalThis,
) {
  const Popout = nativeImagePopout(foundryLike, globals);
  const api = gambitsImageViewerApi(gameLike, globals);
  let viewer = "native";
  try {
    if (api || gambitsImageViewerActive(gameLike)) viewer = GAMBITS_IMAGE_VIEWER_ID;
  } catch {
    viewer = "native";
  }
  return { Popout, api, viewer, fitNativeArt: viewer === "native" };
}

function sharePayload(options) {
  const src = options?.src ?? options?.image ?? "";
  const title = String(options?.window?.title ?? options?.title ?? "Background art");
  const caption = options?.caption ?? options?.window?.caption;
  return {
    image: src,
    src,
    title,
    ...(caption != null && caption !== "" ? { caption } : {}),
    showTitle: options?.showTitle !== false,
    ...(Array.isArray(options?.users) ? { users: options.users } : {}),
  };
}

function invokeGambitShow(api, options) {
  const show = pickShow(api);
  if (typeof show !== "function") return null;
  const payload = sharePayload(options);
  const result = show.call(api, payload, options);
  if (result && typeof result === "object") return result;
  return { via: "gambit-api", options, shareImage: pickShare(api)?.bind(api) };
}

function invokeGambitShare(api, options) {
  const share = pickShare(api);
  if (typeof share !== "function") return false;
  share.call(api, sharePayload(options), options);
  return true;
}

/**
 * Construct a popout through the resolved viewer. Tries a Gambit/compatible show API
 * first when present. If that throws or construction fails while the viewer is active,
 * retry once as the plain native popout so the image still reaches the GM/players.
 * Returns { popout, viewer, fitNativeArt } with popout null when nothing could be built.
 */
export function createNarrativeImagePopout(
  options,
  gameLike = globalThis.game,
  foundryLike = globalThis.foundry,
  globals = globalThis,
  { skipApi = false } = {},
) {
  const resolved = resolveNarrativeViewer(gameLike, foundryLike, globals);
  if (!skipApi && resolved.api) {
    try {
      const shown = invokeGambitShow(resolved.api, options);
      if (shown) return { popout: shown, viewer: resolved.viewer, fitNativeArt: false };
    } catch (err) {
      console.warn("amba-bridge | Gambit's Image Viewer API failed; using native ImagePopout", err);
    }
  }
  if (!resolved.Popout) return { popout: null, viewer: "none", fitNativeArt: true };
  const apiAlreadyTried = Boolean(resolved.api) && !skipApi;
  try {
    const popout = new resolved.Popout(options);
    if (apiAlreadyTried) return { popout, viewer: "native", fitNativeArt: true };
    return { ...resolved, popout };
  } catch (err) {
    if (resolved.viewer === "native" || apiAlreadyTried) {
      console.warn("amba-bridge | narration artwork", err);
      return { popout: null, viewer: "none", fitNativeArt: true };
    }
    console.warn("amba-bridge | Gambit's Image Viewer popout failed; using native ImagePopout", err);
    try {
      return { popout: new resolved.Popout(options), viewer: "native", fitNativeArt: true };
    } catch (nativeErr) {
      console.warn("amba-bridge | narration artwork", nativeErr);
      return { popout: null, viewer: "none", fitNativeArt: true };
    }
  }
}

/**
 * Share a narrative/handout image with players. Prefers a compatible viewer share API,
 * then Foundry ImagePopout.shareImage. Returns { ok, popout, viewer, fitNativeArt }.
 */
export function shareNarrativeImage(
  options,
  gameLike = globalThis.game,
  foundryLike = globalThis.foundry,
  globals = globalThis,
) {
  const resolved = resolveNarrativeViewer(gameLike, foundryLike, globals);
  let apiShareFailed = false;
  if (resolved.api) {
    try {
      if (invokeGambitShare(resolved.api, options)) {
        return { ok: true, popout: null, viewer: resolved.viewer, fitNativeArt: false };
      }
    } catch (err) {
      apiShareFailed = true;
      console.warn("amba-bridge | Gambit's Image Viewer share failed; using native ImagePopout", err);
    }
  }
  const created = createNarrativeImagePopout({
    src: options.src,
    shareable: options.shareable ?? false,
    window: options.window ?? { title: String(options.title ?? "Background art") },
    ...(options.position ? { position: options.position } : {}),
    ...(options.uuid ? { uuid: options.uuid } : {}),
  }, gameLike, foundryLike, globals, { skipApi: true });
  const popout = created.popout;
  const viewer = apiShareFailed ? "native" : created.viewer;
  const fitNativeArt = apiShareFailed ? true : created.fitNativeArt;
  if (!popout || typeof popout.shareImage !== "function") {
    return { ok: false, popout: null, viewer, fitNativeArt };
  }
  const payload = sharePayload(options);
  popout.shareImage({
    image: payload.image,
    title: payload.title,
    showTitle: payload.showTitle,
    ...(payload.users ? { users: payload.users } : {}),
    ...(payload.caption ? { caption: payload.caption } : {}),
  });
  return { ok: true, popout, viewer, fitNativeArt };
}
