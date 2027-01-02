# Green FVTT

Swaps Foundry's default red look for green: forest background, green d20 pause icon, optional dark-green PF2e sheets.

## Drop in your final art
Put files in `D:\FoundryVTT\Data\modules\green-fvtt\assets\` with these exact names (they win automatically over the placeholders):
- `forest-bg.webp` - background (1920x1080 or larger, landscape)
- `d20-green.webp` - pause icon (square, ~256x256, transparent background; it spins)

Any other name/format: set it in Game Settings > Configure Settings > Green FVTT (file picker). Then press F5.

## What it overrides
- `--background-url` CSS var on `<body>` (core default `ui/backgrounds/setup.webp`, used by `#main-background` when no scene is active).
- `#pause img` src (core default `ui/pause.svg`, from `GamePause._prepareContext`) via the `renderGamePause` hook; green band + caption via CSS.
- `body.green-fvtt-sheets` class (setting) enables the dark-green PF2e sheet CSS (same rules as sheet-theme-green; disable that module to avoid doubling up).

## Other modules
These rules stay on the world backdrop, pause icon, and (optional) PF2e sheets. They do not restyle chat, the action HUD, or force-show hidden UI.
- A GM Panel theme switcher can take the backdrop if this module is disabled, or if it removes `body.green-fvtt`.
- RNK Chat, Stylish Action HUD, and RNK Hide 'Em keep chat, HUD, and hidden chrome.
- Sheet-header buttons (Relations Tracker, importer, close) pick up the dark-green header colors when Dark green PF2e sheets is on.

## Limits
The Setup / Join (login) screens render before any module loads, so a module cannot change them.
- Per world: Setup > edit world > "Background Image" sets the Join screen background.
- Setup screen itself: only by editing core files (`resources/app/public/ui/backgrounds/setup.webp`), which updates overwrite.