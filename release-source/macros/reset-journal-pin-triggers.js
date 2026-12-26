// Foundry Script macro. Run as GM in the world whose pins should fire again.
// A pin counts as visited while its "journal-pin:" chat card still exists.
const FLAG = "amba-bridge";
if (!game.user.isGM) {
  ui.notifications.error("Reset journal pin triggers is GM only.");
  return;
}
const messages = game.messages.filter((message) =>
  String(message.getFlag(FLAG, "readAloudPushId") ?? "").startsWith("journal-pin:"),
);
const ids = messages.map((message) => message.id);
if (ids.length) await ChatMessage.deleteDocuments(ids);
let unlocked = 0;
for (const scene of game.scenes) {
  if (scene.getFlag(FLAG, "movementLocked")) {
    await scene.unsetFlag(FLAG, "movementLocked");
    unlocked += 1;
  }
  if (scene.getFlag(FLAG, "exploredPins")) await scene.unsetFlag(FLAG, "exploredPins");
}
const summary = `Reset ${ids.length} journal pin trigger${ids.length === 1 ? "" : "s"}${unlocked ? ` and unlocked ${unlocked} scene${unlocked === 1 ? "" : "s"}` : ""}.`;
ui.notifications.info(summary);
console.log(`amba-bridge | ${summary}`);
