# Blue FVTT

Swaps Foundry's default red look for blue: watercolor water-and-sky background, blue d20 pause icon, optional dark-blue PF2e sheets.

## Drop in your final art
Put files in `D:\FoundryVTT\Data\modules\blue-fvtt\assets\` with these exact names (they win automatically over the placeholders):
- `water-sky-bg.webp` - background (1920x1080 or larger, landscape)
- `d20-blue.webp` - pause icon (square, ~256x256, transparent background; it spins)

Any other name/format: set it in Game Settings > Configure Settings > Blue FVTT (file picker). Then press F5.

## What it overrides
- `--background-url` CSS var on `<body>` (core default `ui/backgrounds/setup.webp`, used by `#main-background` when that element exists).
- Foundry v14 game-view backdrop: `html`, `body.game`, and a blank `#board`, using `--blue-fvtt-background`.
- `#pause img` src (core default `ui/pause.svg`, from `GamePause._prepareContext`) via the `renderGamePause` hook; blue band + caption via CSS.
- `body.blue-fvtt-sheets` class (setting) enables the dark-blue PF2e sheet CSS (same rules as sheet-theme-dark-blue; disable that module to avoid doubling up).

## Other modules
These rules stay on the world backdrop, pause icon, and (optional) PF2e sheets. They do not restyle chat, the action HUD, or force-show hidden UI.
- A GM Panel theme switcher can take the backdrop if this module is disabled, or if it removes `body.blue-fvtt`.
- RNK Chat, Stylish Action HUD, and RNK Hide 'Em keep chat, HUD, and hidden chrome.
- Sheet-header buttons (Relations Tracker, importer, close) pick up the dark-blue header colors when Dark blue PF2e sheets is on.

## Limits
The Setup / Join (login) screens render before any module loads, so a module cannot change them.
- Per world: Setup > edit world > "Background Image" sets the Join screen background.
- Setup screen itself: only by editing core files (`resources/app/public/ui/backgrounds/setup.webp`), which updates overwrite.

## Foundry v14 no-scene backdrop (#192)
In the Foundry v14 game view, `<body>` is `body.vtt.game` and there is **no** `#main-background` element (that div only exists in the setup/join layout, which loads no modules). When no scene is drawn, v14 hides `canvas#board` (`Canvas#drawBlank`) and the page `body` shows. Core paints that no-scene backdrop on `body.game` (and related v14 background styling), which is why rules that only target `#main-background` / `--background-url` never change the game view.

`blue-fvtt.css` paints the water-and-sky art on `html`, `body.blue-fvtt.game`, and a blank `#board`, using `--blue-fvtt-background`. `applyBackground()` sets that variable (and matching inline backgrounds while no real scene is showing) to the configured image or the resolved default art.

The orange/red art seen in game is often Foundry v14's built-in default scene "Foundry Virtual Tabletop" (`NUEDEFAULTSCENE0`, background `nue/defaultscene/fvtt-background.webp`, identical to `ui/backgrounds/setup.webp`).

Default-scene rules on `ready` (GM only):
- A scene other than Foundry's default scene is active or viewed: do nothing (never hijack it).
- No real scene active/viewed (`!game.scenes.active` / `!canvas.scene`), including worlds that already have other scenes, or Foundry's default scene is showing:
  - if a `Blue FVTT` scene exists, activate it;
  - otherwise create and activate `Blue FVTT`.
