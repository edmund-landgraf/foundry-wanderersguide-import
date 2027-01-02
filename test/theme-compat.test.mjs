import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const files = {
  greenSheet: new URL("../modules/sheet-theme-green/green.css", import.meta.url),
  blueSheet: new URL("../modules/sheet-theme-dark-blue/dark-blue.css", import.meta.url),
  greenUi: new URL("../modules/green-fvtt/styles/green-fvtt.css", import.meta.url),
  blueUi: new URL("../modules/blue-fvtt/styles/blue-fvtt.css", import.meta.url),
};

function css(key) {
  return readFileSync(files[key], "utf8");
}

test("sheet themes color window-header buttons so Relations Tracker stays readable", () => {
  for (const key of ["greenSheet", "blueSheet", "greenUi", "blueUi"]) {
    const text = css(key);
    assert.match(text, /\.window-header \.header-button/);
    assert.match(text, /\.window-header \.header-control/);
  }
});

test("green and blue UI themes do not paint every body, chat, or HUD", () => {
  for (const key of ["greenUi", "blueUi"]) {
    const text = css(key);
    assert.doesNotMatch(text, /body\s*,\s*body/);
    assert.doesNotMatch(text, /(?<!green-fvtt|blue-fvtt),\s*body\s*\{[^}]*--background-url/);
    assert.match(text, /body\.(green|blue)-fvtt\s*\{[^}]*--background-url/);
    assert.match(text, /body\.(green|blue)-fvtt #main-background/);
    assert.match(text, /body\.(green|blue)-fvtt #pause img/);
    assert.doesNotMatch(text, /#chat\b|#chat-log\b|#action-hud\b|#hud\b|token-hud/);
  }
  assert.doesNotMatch(css("greenUi"), /body\s*\{\s*--background-url/);
  assert.doesNotMatch(css("blueUi"), /body\s*\{\s*--background-url/);
});
