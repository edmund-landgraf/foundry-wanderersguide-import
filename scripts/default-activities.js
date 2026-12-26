import { sluggify } from "./mapping.js";

export const WG_DEFAULT_EXPLORATION_ACTIVITIES = Object.freeze([
  "Avoid Notice",
  "Cover Tracks",
  "Defend",
  "Detect Magic",
  "Follow the Expert",
  "Hustle",
  "Investigate",
  "Repeat a Spell",
  "Scout",
  "Search",
  "Track",
  "Treat Wounds",
]);

function traitName(value, traitNames) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return traitNames.get(value) ?? String(value);
  return value?.name ?? value?.label ?? value?.type ?? "";
}

function catalogActivities(exp) {
  const traitNames = new Map((exp?.content?.traits ?? []).map((trait) => [trait.id, trait.name]));
  const abilities = exp?.content?.abilityBlocks;
  if (!Array.isArray(abilities)) return [];
  return abilities
    .filter((ability) => ability?.type === "action")
    .filter((ability) => {
      const traits = ability.traits ?? ability.trait_ids ?? ability.meta_data?.traits ?? [];
      return traits.map((trait) => traitName(trait, traitNames)).some((trait) => String(trait).toLowerCase() === "exploration");
    })
    .map((ability) => ability.name)
    .filter(Boolean);
}

export function appendDefaultExplorationActivities(plan, exp = null) {
  const catalog = catalogActivities(exp);
  const names = [...new Set(catalog.length ? catalog : WG_DEFAULT_EXPLORATION_ACTIVITIES)];
  const existing = new Set((plan.entries ?? []).map((entry) => entry.kind + ":" + sluggify(entry.name)));
  const defaults = names
    .filter((name) => !existing.has("feat:" + sluggify(name)))
    .map((name, index) => ({
      kind: "feat",
      packType: "feat",
      name,
      slug: sluggify(name),
      sourcePath: "wgi.defaults.exploration[" + index + "]",
      defaultActivity: "exploration",
    }));
  plan.entries = [...(plan.entries ?? []), ...defaults];
  return plan;
}
