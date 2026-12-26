import { adjacentMechanic, enrichFoundryMechanics } from "./inlineMechanics.mjs";
// Resolve explicit rules references against the installed PF2e system, not guessed IDs.
// Kept independent of Foundry globals so the same implementation can be used by publishers.
const ROUTES = {
  spells:"spell", feats:"feat", actions:"action", monsterabilities:"ability",
  conditions:"condition", equipment:"equipment", weapons:"equipment", armor:"equipment", shields:"equipment", monsters:"creature", hazards:"hazard",
  ancestries:"ancestry", heritages:"heritage", backgrounds:"background", classes:"class",
  deities:"deity", rituals:"spell", traits:"trait", skills:"skill", rules:"rule", languages:"language",
  monsterfamilies:"creature-family", planes:"plane", diseases:"disease", domains:"domain", weapongroups:"weapon-group", npcs:"creature"
};
// These source categories have no guaranteed standalone native document. Keep the source link.
const SOURCE_ONLY = new Set(["creature-family","plane","domain","weapon-group"]);
const EQUIPMENT = new Set(["weapon","armor","shield","equipment","consumable","treasure","backpack","kit","book"]);
const ALIASES = {
  spell: {"magic-missile":"force-barrage","produce-flame":"ignition","ray-of-frost":"frostbite",
    "shocking-grasp":"thunderstrike","burning-hands":"breathe-fire","mage-armor":"mystic-armor",
    "magic-weapon":"runic-weapon","true-strike":"sure-strike","acid-splash":"caustic-blast",
    "disrupt-undead":"vitality-lash","chill-touch":"void-warp","dimension-door":"translocate",
    "flaming-sphere":"floating-flame"},
  condition: {"flat-footed":"off-guard"},
  ability: {"attack-of-opportunity":"reactive-strike"}
};
const CONDITIONS = ["blinded","clumsy","confused","controlled","dazzled","deafened","doomed","drained",
  "dying","enfeebled","fascinated","fatigued","flat-footed","fleeing","frightened","grabbed",
  "immobilized","off-guard","paralyzed","petrified","prone","restrained","sickened","slowed",
  "stunned","stupefied","unconscious","wounded"];
const BASIC_ACTIONS = ["Recall Knowledge","Reactive Strike","Aid","Delay","Demoralize","Escape","Grapple",
  "Disarm","Feint","Hide","Leap","Seek","Sneak","Stand","Step","Stride","Strike","Trip","Tumble Through",
  "Raise a Shield","Take Cover","Treat Wounds"];
export const slug = value => String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g,"")
  .toLowerCase().replace(/['’]/g,"").replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
const escapeRegex = s => s.replace(/[.*+?^\x24{}()|[\]\\]/g,"\\$&");
const decode = s => String(s ?? "").replace(/&(?:amp|lt|gt|quot|apos|#39);/g,m=>({"&amp;":"&","&lt;":"<","&gt;":">","&quot;":'"',"&apos;":"'","&#39;":"'"}[m]));
const escapeHtml = s => String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const labelText = s => decode(String(s).replace(/<[^>]*>/g,"").replace(/[*_]+/g,"")).trim();
const lookupSlug = (kind, label) => slug(kind === "condition" ? label.replace(/\s+\d+$/,"") : label);
const SKILL_NAMES=["Acrobatics","Arcana","Athletics","Crafting","Deception","Diplomacy","Intimidation","Lore","Medicine","Nature","Occultism","Performance","Religion","Society","Stealth","Survival","Thievery"];
const SKILLS=new Set(SKILL_NAMES.map(slug));
const SKILL_PATTERN=SKILL_NAMES.filter(x=>x!=="Lore").join("|");
const own=(obj,key)=>Object.prototype.hasOwnProperty.call(obj??{},key);
// Documented PF2e Remaster renames (system migration 853 and Remaster Changes).
export const LANGUAGE_ALIASES=Object.freeze({abyssal:"chthonian",aquan:"thalassic",auran:"sussuran",celestial:"empyrean",druidic:"wildsong",gnoll:"kholo",grippli:"tripkee",ignan:"pyric",infernal:"diabolic",sylvan:"fey",terran:"petran",undercommon:"sakvroth"});
export function normalizeLanguage(value, languages=globalThis.CONFIG?.PF2E?.languages) {
  const key=slug(value);
  if(!key)return null;
  if(!languages)return LANGUAGE_ALIASES[key]??key;
  if(own(languages,key))return key;
  const renamed=LANGUAGE_ALIASES[key];
  return renamed&&own(languages,renamed)?renamed:null;
}
// Curated synonyms only; exact page/section names are checked at runtime.
// Don't equate "basic" with Basic Actions, or an area name with an action.
const RULE_PAGES=Object.freeze({
  counteract:"counteracting",counteracted:"counteracting",counteracts:"counteracting","counteract-check":"counteracting",
  "difficult-terrain":"terrain-and-cover","greater-difficult-terrain":"terrain-and-cover","hazardous-terrain":"terrain-and-cover",
  "standard-cover":"terrain-and-cover","lesser-cover":"terrain-and-cover","greater-cover":"terrain-and-cover",
  "precise-sense":"senses","imprecise-sense":"senses",imprecise:"senses","vague-sense":"senses",
  "low-light-vision":"senses",darkvision:"senses","greater-darkvision":"senses",
  drowning:"special-battles",suffocation:"special-battles","drowning-and-suffocation":"special-battles",
  "drowning-and-suffocating":"special-battles","hold-their-breath":"special-battles","holding-their-breath":"special-battles",
  elite:"monster-adjustments","elite-adjustment":"monster-adjustments","elite-adjustments":"monster-adjustments",
  weak:"monster-adjustments","weak-adjustment":"monster-adjustments","weak-adjustments":"monster-adjustments",
  falls:"falling","increased-space-and-reach-if-theyre-large-or-larger":"size-and-reach",
  "recall-knowledge-creature-identification":"creature-identification"
});
function ruleTarget(key,href) {
  const id=String(href??"").match(/[?&](?:ID|id)=(\d+)/)?.[1];
  if(["563","2638"].includes(id)&&/^recall-knowledge-/.test(key))return "creature-identification";
  // Generic "specific lore" or "basic" is not a complete rule title.
  return own(RULE_PAGES,key)?RULE_PAGES[key]:key;
}
function ruleAutomation(ref,before,after) {
  if(ref?.kind!=="rule")return null;
  const key=slug(ref.label),id=String(ref.href??"").match(/[?&](?:ID|id)=(\d+)/)?.[1];
  if(key==="basic"&&["329","2297"].includes(id)){
    const left=before.match(/\bDC\s+(\d+)\s+$/i);
    const right=after.match(/^\s+(Fortitude|Reflex|Will)(?:\s+save)?\b/i);
    if(left&&right)return {left:left[0].length,right:right[0].length,status:"nativeCheck",markup:"@Check["+right[1].toLowerCase()+"|dc:"+left[1]+"|basic]{"+escapeHtml(left[0]+ref.label+right[0])+"}"};
  }
  if(["cone","emanation","burst","line"].includes(key)){
    const left=before.match(/\b(\d+)[ -](?:foot|feet|ft\.?)\s+$/i);
    if(left&&Number(left[1])>0)return {left:left[0].length,right:0,status:"nativeTemplate",markup:"@Template[type:"+key+"|distance:"+left[1]+"]{"+escapeHtml(left[0]+ref.label)+"}"};
  }
  return null;
}
function traitKeys(key) {
  const normalized=key.replace(/-(?:feet|foot|ft)$/,"").replace(/^(deadly|fatal|fatal-aim|two-hand|jousting)-1(d\d+)$/,"$1-$2");
  const candidates=[key,normalized];
  const versatile=normalized.match(/^versatile-(bludgeoning|piercing|slashing|[bps])$/);
  if(versatile)candidates.push("versatile-"+({bludgeoning:"b",piercing:"p",slashing:"s"}[versatile[1]]??versatile[1]));
  // Only generic rule descriptions for known parameter families; preserve the
  // original number/damage choice in the visible label, never invent trait data.
  const family=normalized.match(/^(reach|thrown|volley|reload|deadly|fatal|fatal-aim|two-hand|jousting|versatile)-(?:\d+|\d*d\d+|[bps](?:-or-[bps])*)$/);
  if(family)candidates.push(family[1]);
  if(/^versatile-[bps](?:-or-[bps])+$/.test(normalized)){
    candidates.push("versatile-"+normalized.split("-")[1]);
  }
  return [...new Set(candidates)];
}
function traitDescription(key,descriptions,localize) {
  for(const candidate of traitKeys(key)){
    if(!own(descriptions,candidate))continue;
    const value=descriptions[candidate];
    if(typeof value!=="string"||!value.trim())continue;
    // Use the installed system's real localized description, not a guessed key.
    let tooltip;
    try {tooltip=localize(value);}catch{continue;}
    if(typeof tooltip==="string"&&tooltip.trim()&&(!/^PF2E\./.test(value)||tooltip!==value))return tooltip;
  }
  return null;
}
function skillSlug(label) {
  const key=slug(label);
  // Generic Lore is a category, not a rollable statistic on every actor.
  return (SKILLS.has(key)&&key!=="lore")||/^[a-z0-9]+(?:-[a-z0-9]+)*-lore$/.test(key)?key:null;
}
function skillCheck(label,dc,display) {
  return "@Check["+skillSlug(label)+"|dc:"+dc+"]{"+escapeHtml(decode(display))+"}";
}
function checkContext(before,after,label) {
  if(!skillSlug(label))return null;
  const prefix=before.match(/\bDC\s+(\d+)\s+$/i);
  const suffix=after.match(/^\s+check\b/i);
  if(prefix&&suffix)return {left:prefix[0].length,right:suffix[0].length,dc:prefix[1],display:prefix[0]+label+suffix[0]};
  const following=after.match(/^\s+check\s*(?:\(\s*)?DC\s+(\d+)\s*\)?/i);
  if(following)return {left:0,right:following[0].length,dc:following[1],display:label+following[0]};
  return null;
}

/** Only recognized AoN entity URLs are typed. Search URLs and arbitrary URLs are not evidence of type. */
export function sourceReference(label, href) {
  try {
    const url = new URL(decode(href), "https://2e.aonprd.com/");
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!["2e.aonprd.com","aonprd.com","www.aonprd.com"].includes(url.hostname)) return null;
    if (!/^\d+$/.test(url.searchParams.get("ID") ?? url.searchParams.get("id") ?? "")) return null;
    const kind = ROUTES[url.pathname.match(/^\/([a-z]+)\.aspx$/i)?.[1]?.toLowerCase()];
    const name = labelText(label);
    return typeof kind === "string" && name ? {kind,label:name,href:url.href,sourceSystem:"aon",sourceId:url.searchParams.get("ID") ?? url.searchParams.get("id")} : null;
  } catch { return null; }
}
const WG_KINDS={item:"equipment","creature-ability":"ability",spell:"spell",feat:"feat",action:"action",
  condition:"condition",creature:"creature",hazard:"hazard",effect:"effect",ancestry:"ancestry",
  heritage:"heritage",background:"background",class:"class",deity:"deity",trait:"trait",skill:"skill",rule:"rule",language:"language",
  "creature-family":"creature-family",plane:"plane",disease:"disease",domain:"domain","weapon-group":"weapon-group",npc:"creature"};
function anchorReference(attrs,inner) {
  const href=/\bhref\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2]??"";
  const explicit=sourceReference(inner,href);
  if(explicit) return explicit;
  const rawKind=/\bdata-wg-type\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2]??
    /\bdata-pf2-reference-kind\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2];
  const kind=WG_KINDS[rawKind]??(rawKind==="equipment"||rawKind==="ability"?rawKind:null);
  const label=labelText(inner);
  if(!kind||typeof kind!=="string"||!label)return null;
  const safeHref=/^https?:\/\//i.test(href)?decode(href):"https://2e.aonprd.com/Search.aspx?q="+encodeURIComponent(label);
  const sourceId=/\bdata-(?:wg-id|pf2-source-id)\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2];
  return {kind,label,href:safeHref,...(sourceId?{sourceSystem:"wg",sourceId}: {})};
}
export function collectSourceReferences(raw) {
  const refs = [];
  for (const m of String(raw ?? "").matchAll(/\[([^\]\n]+)\]\(([^)\s]+)\)/g)) {
    const ref = sourceReference(m[1],m[2]); if (ref) refs.push(ref);
  }
  for (const m of String(raw ?? "").matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const ref = anchorReference(m[1],m[2]); if (ref) refs.push(ref);
  }
  return refs;
}

function canContain(pack,kind) {
  if (!String(pack.collection ?? "").startsWith("pf2e.")) return false;
  const n = pack.documentName ?? pack.metadata?.type;
  const id = pack.collection;
  if (kind === "creature" || kind === "hazard") return n === "Actor";
  if (n !== "Item") return false;
  if (kind === "disease") return true; // Afflictions may be in any PF2e Item pack.
  // Index authoritative document types, not guesses based on pack names.
  // The creature ability glossary is the documented exception.
  if (kind === "ability") return id.includes("bestiary-ability-glossary");
  if (kind === "action") return !id.includes("bestiary-ability-glossary");
  return true;
}
function typeMatches(type,kind) {
  if (kind === "creature") return type === "npc";
  if (kind === "disease") return type === "affliction";
  if (kind === "equipment") return EQUIPMENT.has(type);
  if (kind === "ability") return type === "action";
  return type === kind;
}
// Exact, known PF2e single-family pack IDs are used only to classify failed
// indexes. Successful indexes always use actual document types.
const KNOWN_PACK_KINDS = Object.freeze({
  "pf2e.spells-srd": ["spell"],
  "pf2e.feats-srd": ["feat"],
  "pf2e.equipment-srd": ["equipment"],
  "pf2e.conditionitems": ["condition"],
  "pf2e.actionspf2e": ["action"],
  "pf2e.bestiary-ability-glossary": ["ability"],
});
function failedPackCouldContain(pack, kind) {
  const known = KNOWN_PACK_KINDS[pack.collection];
  return !known || known.includes(kind);
}
// A same-named curse, poison, action or ordinary effect is not a disease.
function documentMatches(doc,kind) {
  return !!doc && typeMatches(doc.type,kind) && (kind !== "disease" ||
    Array.isArray(doc.system?.traits?.value) && doc.system.traits.value.includes("disease"));
}
const cache = new WeakMap();
async function index(pack) {
  if (!cache.has(pack)) {
    const promise = Promise.resolve().then(()=>pack.getIndex((pack.documentName??pack.metadata?.type)==="JournalEntry"?{}:{fields:["system.slug","type"]}))
      .then(entries=>Array.from(entries ?? []))
      .catch(error=>{ cache.delete(pack); throw error; });
    cache.set(pack,promise);
  }
  return cache.get(pack);
}
export function createReferenceResolver(packs = [], {
  traitDescriptions = globalThis.CONFIG?.PF2E?.traitsDescriptions ?? {},
  languages = globalThis.CONFIG?.PF2E?.languages ?? {},
  referenceMappings = {},
  localize = value => globalThis.game?.i18n?.localize?.(value) ?? value
} = {}) {
  const available = Array.from(packs ?? []);
  const memo = new Map();
  const kindIndexes = new Map();
  let journalPromise;
  return async (kind, label, ref={}) => {
    const key = lookupSlug(kind,label);
    const cacheKey = JSON.stringify([kind,key,ref.sourceSystem,ref.sourceId,kind==="rule"?ref.href:undefined]);
    if (!memo.has(cacheKey)) memo.set(cacheKey, resolve(kind,key,ref));
    return memo.get(cacheKey);
  };
  async function journals() {
    const pack=available.find(p=>p.collection==="pf2e.journals"&&(p.documentName??p.metadata?.type)==="JournalEntry");
    if(!pack)return {status:"missing",pages:[]};
    if(!journalPromise)journalPromise=(async()=>{
      try{
        const entries=(await index(pack)).filter(e=>["gm-screen","remaster-changes"].includes(slug(e.name)));
        const docs=await Promise.all(entries.map(e=>pack.getDocument(e._id)));
        const pages=docs.flatMap((doc,i)=>Array.from(doc?.pages??[]).filter(p=>typeof p.uuid==="string"&&p.uuid.startsWith("Compendium."+pack.collection+".")&&p.uuid.includes(".JournalEntryPage.")).map(p=>({page:p,journal:slug(entries[i].name)})));
        return {status:"resolved",pages};
      }catch{return {status:"unavailable",pages:[]};}
    })();
    return journalPromise;
  }
  async function resolve(kind,key,ref) {
    if (!key) return {status:"missing"};
    if(SOURCE_ONLY.has(kind))return {status:"missing",reason:"noVerifiedNativeTarget"};
    if(kind==="language"){
      const normalized=normalizeLanguage(key,languages);
      if(!normalized)return {status:"missing"};
      let name;
      try{name=localize(languages[normalized]);}catch{return {status:"unavailable"};}
      if(typeof name!=="string"||!name.trim()||/^PF2E\./.test(name))return {status:"missing"};
      // A language is a native actor value, not an Item or its own journal document.
      return {status:normalized===key?"nativeLanguage":"languageAlias",language:normalized,tooltip:normalized===key?"PF2e language: "+name:"PF2e Remaster language: "+name};
    }
    if(kind==="rule"){
      const result=await journals();
      if(result.status!=="resolved")return {status:result.status};
      const target=ruleTarget(key,ref?.href);
      // Don't link broad navigation pages or unknown short words; only exact
      // titles, verified headings, and curated rule synonyms.
      const broad=new Set(["gm-screen","player-screen","playing-the-game","running-the-game","subsystems-and-variant-rules"]);
      const candidates=result.pages.filter(({page,journal})=>{
        if(journal!=="gm-screen"||broad.has(slug(page.name)))return false;
        if(slug(page.name)===target)return true;
        return [...String(page.text?.content??"").matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi)].some(m=>slug(labelText(m[1]))===target);
      });
      if(candidates.length!==1)return {status:candidates.length?"ambiguous":"missing"};
      return {status:"resolved",uuid:candidates[0].page.uuid};
    }
    if(kind==="trait"||kind==="skill"){
      if(kind==="skill"&&!SKILLS.has(key)&&!skillSlug(key))return {status:"missing"};
      const tooltip=kind==="trait"?traitDescription(key,traitDescriptions,localize):null;
      // A native trait tooltip is more precise than a generic journal page; preserve
      // the original source link and never invent a trait Item UUID.
      if(tooltip)return {status:"nativeTrait",tooltip};
      const result=await journals();
      if(result.status!=="resolved")return {status:result.status};
      try{
        const pageName=kind==="trait"?"traits":"skill-actions";
        const pages=result.pages.filter(({page,journal})=>journal==="gm-screen"&&slug(page.name)===pageName);
        if(pages.length!==1)return {status:pages.length?"ambiguous":"missing"};
        const page=pages[0].page;
        const keys=kind==="trait"?traitKeys(key):[key.endsWith("-lore")?"lore":key];
        const cells=[...String(page.text?.content??"").matchAll(/<tr\b[^>]*>\s*<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m=>slug(labelText(m[1])));
        if(!keys.some(k=>cells.includes(k)))return {status:"missing"};
        return {status:"resolved",uuid:page.uuid};
      }catch{return {status:"unavailable"};}
    }
    const identity = ref.sourceSystem && ref.sourceId ? [ref.sourceSystem,kind,ref.sourceId].join(":") : null;
    const expected = identity && own(referenceMappings,identity) ? referenceMappings[identity] : null;
    // Verified exact identities do not depend on uniqueness across packs.
    if (expected) {
      const prefix = p => "Compendium."+p.collection+"."+(p.documentName??p.metadata?.type)+".";
      const pack = available.find(p => canContain(p,kind) && expected.startsWith(prefix(p)));
      if (!pack) return {status:"missing"};
      const id = expected.slice(prefix(pack).length);
      if (!id || id.includes(".")) return {status:"missing"};
      try {
        const doc = await pack.getDocument(id);
        return documentMatches(doc,kind) && doc.uuid === expected
          ? {status:"resolved",uuid:doc.uuid,identityVerified:true} : {status:"missing"};
      } catch { return {status:"unavailable"}; }
    }
    if (!kindIndexes.has(kind)) kindIndexes.set(kind, (async () => {
      const relevant = available.filter(p => canContain(p, kind));
      const indexed = await Promise.allSettled(relevant.map(async pack => ({pack, entries:await index(pack)})));
      const unavailablePacks = indexed.flatMap((x,i) =>
        x.status === "rejected" && failedPackCouldContain(relevant[i],kind) ? [relevant[i].collection] : []);
      const bySlug = new Map();
      for (const result of indexed) {
        if (result.status !== "fulfilled") continue;
        const {pack,entries} = result.value;
        for (const e of entries) {
          if (!typeMatches(e.type,kind)) continue;
          const row = {pack,e};
          for (const k of new Set([e.system?.slug,slug(e.name)].filter(Boolean))) {
            const bucket=bySlug.get(k)??[];
            bucket.push(row); bySlug.set(k,bucket);
          }
        }
      }
      return {bySlug,unavailablePacks};
    })());
    const lookup = await kindIndexes.get(kind);
    // Relevant or unclassified failures can hide duplicates; fail closed.
    if (lookup.unavailablePacks.length) return {status:"unavailable",unavailablePacks:lookup.unavailablePacks};
    const matches = k => lookup.bySlug.get(k)??[];
    let hits = matches(key), alias = false;
    if (!hits.length && ALIASES[kind]?.[key]) { hits=matches(ALIASES[kind][key]); alias=true; }
    const unique = [...new Map(hits.map(h=>[h.pack.collection+"."+h.e._id,h])).values()];
    if (unique.length !== 1) return {status:unique.length ? "ambiguous":"missing"};
    const {pack,e} = unique[0];
    try {
      const doc = await pack.getDocument(e._id);
      if (!documentMatches(doc,kind) || typeof doc.uuid !== "string" ||
          !doc.uuid.startsWith("Compendium."+pack.collection+".")) return {status:"missing"};
      return {status:alias?"alias":"resolved",uuid:doc.uuid,identityVerified:false};
    } catch { return {status:"unavailable"}; }
  }
}
// Canonical safe anchor for transport through the stat-block parser.
export function referenceAnchor(ref) {
  const identity=ref.sourceSystem==="wg"&&ref.sourceId?' data-wg-id="'+escapeHtml(ref.sourceId)+'"':"";
  return '<a href="'+escapeHtml(ref.href)+'" data-pf2-reference-kind="'+escapeHtml(ref.kind)+'"'+identity+'>'+escapeHtml(ref.label)+'</a>';
}
function uuidLink(uuid,label) {
  return "@UUID["+uuid+"]{"+escapeHtml(decode(label))+"}";
}
// Protect existing anchors, HTML attributes, code, and Foundry enrichers (including nested dice brackets).
function protectedEnd(s,i) {
  const tail=s.slice(i);
  const block=tail.match(/^<(a|pre|code|script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/i);
  if(block) return i+block[0].length;
  const tag=tail.match(/^<!--[\s\S]*?-->|^<[^>]+>/);
  if(tag) return i+tag[0].length;
  const md=tail.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/);
  if(md) return i+md[0].length;
  const start=tail.match(/^@[A-Za-z][\w-]*\[|^\[\[/);
  if(!start) return i;
  let j=i+start[0].length,depth=start[0]==="[["?2:1;
  for(;j<s.length&&depth;j++){if(s[j]==="[")depth++;else if(s[j]==="]")depth--;}
  if(depth) return s.length;
  if(s[j]==="{"){const end=s.indexOf("}",j);if(end>=0)j=end+1;}
  return j;
}
function groups(refs) {
  const byLabel = new Map();
  for(const r of refs) {
    const key=r.label.toLowerCase();
    // These nouns require explicit links; do not infer them from ordinary prose.
    if(SOURCE_ONLY.has(r.kind)||r.kind==="disease")continue;
    // Avoid linking ordinary uses of ambiguous rule/language words after parsing.
    if(r.kind==="rule"&&["basic","line","burst","cone","emanation","weak","elite","imprecise","falls"].includes(key))continue;
    if(r.kind==="language"&&["common","fey","wildsong"].includes(key))continue;
    const bucket=byLabel.get(key)??new Map();
    bucket.set(r.kind+":"+r.href,r);byLabel.set(key,bucket);
  }
  return byLabel;
}
export async function enrichReferences(html, resolve, refs=[]) {
  const s=String(html??"");
  const stats={resolved:0,alias:0,missing:0,ambiguous:0,unavailable:0,nativeTrait:0,nativeCheck:0,nativeLanguage:0,languageAlias:0,nativeTemplate:0};
  const hints=groups(refs);
  const names=[...CONDITIONS,...BASIC_ACTIONS].sort((a,b)=>b.length-a.length);
  const re=new RegExp("(?<![\\p{L}\\p{N}_-])(?:"+[...new Set(names.map(escapeRegex))].join("|")+")(?![\\p{L}\\p{N}_-])","giu");
  async function link(ref,original,fallback) {
    // Foundry labels cannot contain curly braces; do not generate malformed markup.
    if(/[{}\[\]\r\n]/.test(ref.label))return original;
    const hit=await resolve(ref.kind,ref.label,ref);
    stats[hit.status]=(stats[hit.status]??0)+1;
    if(hit.uuid)return uuidLink(hit.uuid,ref.label);
    if(hit.tooltip){
      const marker=hit.language?' data-pf2-native-language="'+escapeHtml(hit.language)+'"':' data-pf2-native-trait="true"';
      return '<a href="'+escapeHtml(ref.href)+'"'+marker+' data-tooltip="'+escapeHtml(hit.tooltip)+'">'+escapeHtml(decode(ref.label))+'</a>';
    }
    return fallback;
  }
  async function linkWords(part) {
    let out="",pos=0;
    for(const m of part.matchAll(re)) {
      const label=m[0], key=label.toLowerCase(), start=m.index;
      out+=part.slice(pos,start);pos=start+label.length;
      const before=part.slice(0,start), after=part.slice(pos);
      // Bare prose is not evidence of a rule reference. Value-bearing conditions
      // and explicit mechanical phrases are the only inferred condition links.
      const valued=/^\s+\d+\b/.test(after);
      const conditionWord=/^\s+condition\b/i.test(after);
      const mechanical=/\b(?:becomes?|knocked|rendered)\s*$/i.test(before)
        && !["controlled","drained","grabbed","confused","restrained"].includes(key);
      if (CONDITIONS.includes(key) && (valued || conditionWord || mechanical)) {
        out+=await link({kind:"condition",label},label,label);
      } else if(BASIC_ACTIONS.includes(label) && (label.includes(" ") || /^\s+action\b/i.test(after))) {
        out+=await link({kind:"action",label},label,label);
      } else out+=label;
    }
    return out+part.slice(pos);
  }
  async function textPart(part, following=""){
    // Only explicit check phrases become rolls. Skill modifiers, proficiency
    // requirements and bare skill names remain informational.
    const checks=new RegExp("\\bDC\\s+(\\d+)\\s+("+SKILL_PATTERN+")\\s+check\\b|\\b("+SKILL_PATTERN+")\\s+check\\s*(?:\\(\\s*)?DC\\s+(\\d+)\\s*\\)?","gi");
    let out="",pos=0;
    for(const m of part.matchAll(checks)){
      out+=await linkWords(part.slice(pos,m.index));
      const end=m.index+m[0].length;
      if (adjacentMechanic(part.slice(end)+following,skillCheck(m[2]??m[3],m[1]??m[4],m[0]))) out+=m[0];
      else { out+=skillCheck(m[2]??m[3],m[1]??m[4],m[0]); stats.nativeCheck++; }
      pos=end;
    }
    return out+await linkWords(part.slice(pos));
  }
  async function templateText(part, following=""){
    // Plain, explicit measured areas are sufficient; never require a rules link.
    // Protected HTML/Foundry tokens are handled by the outer scanner.
    const areas = /\b([1-9]\d{0,3})[ -](?:foot|feet|ft\.?)\s+(burst|emanation|cone|line)\b(?!\s+of\s+sight\b)/gi;
    let out="",pos=0;
    for (const m of part.matchAll(areas)) {
      const end=m.index+m[0].length;
      out+=await textPart(part.slice(pos,m.index));
      const next=part.slice(end)+following;
      if (/^(?:\s|<\/?(?:strong|b|em|i|span|small|u|mark)\b[^>]*>)*[,.;:]?\s*@Template\[/i.test(next)) out+=m[0];
      else {
        out+="@Template[type:"+m[2].toLowerCase()+"|distance:"+m[1]+"]{"+escapeHtml(m[0])+"}";
        stats.nativeTemplate++;
      }
      pos=end;
    }
    return out+await textPart(part.slice(pos),following);
  }
  let result="",pos=0,plain=0;
  while(pos<s.length) {
    if(!"<@[".includes(s[pos])){pos++;continue;}
    const end=protectedEnd(s,pos);
    if(end===pos){pos++;continue;}
    const token=s.slice(pos,end);
    const anchor=token.match(/^<a\b([^>]*)>([\s\S]*?)<\/a>$/i);
    const md=token.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)$/);
    let ref=anchor&&/\bdata-pf2-native-(?:trait|language)\s*=/i.test(anchor[1])?null:anchor?anchorReference(anchor[1],anchor[2]):md?sourceReference(md[1],md[2]):null;
    if (!ref && anchor && /\bhref\s*=\s*(["'])#wg(?:[^"']*)\1/i.test(anchor[1])) {
      const candidates=hints.get(labelText(anchor[2]).toLowerCase());
      if (candidates?.size===1) ref=[...candidates.values()][0];
    }
    const automation=ruleAutomation(ref,s.slice(plain,pos),s.slice(end));
    if(automation && !adjacentMechanic(s.slice(end+automation.right),automation.markup)){
      result+=await templateText(s.slice(plain,pos-automation.left));
      result+=automation.markup;stats[automation.status]++;pos=end+automation.right;plain=pos;continue;
    }
    const check=ref?.kind==="skill"?checkContext(s.slice(plain,pos),s.slice(end),ref.label):null;
    if(check && !adjacentMechanic(s.slice(end+check.right),skillCheck(ref.label,check.dc,check.display))){
      result+=await templateText(s.slice(plain,pos-check.left));
      result+=skillCheck(ref.label,check.dc,check.display);
      stats.nativeCheck++;pos=end+check.right;plain=pos;continue;
    }
    result+=await templateText(s.slice(plain,pos),s.slice(pos));
    const fallback=ref&&(md||!/^https?:\/\//i.test(/\bhref\s*=\s*(["'])(.*?)\1/i.exec(anchor?.[1]??"")?.[2]??""))?referenceAnchor(ref):token;
    result+=ref?await link(ref,token,fallback):token;
    pos=end;plain=end;
  }
  result+=await templateText(s.slice(plain));
  return {html:enrichFoundryMechanics(result),stats};
}

/** Enrich only authored description fields; never touch rules, IDs, raw notes/pre blocks, or compendium copies. */
export async function enrichMappedSource(source, items=[], raw="", packs=globalThis.game?.packs, resolver) {
  const resolve=resolver??createReferenceResolver(packs);
  const refs=collectSourceReferences(raw);
  const totals={resolved:0,alias:0,missing:0,ambiguous:0,unavailable:0,nativeTrait:0,nativeCheck:0,nativeLanguage:0,languageAlias:0,nativeTemplate:0};
  async function field(obj,key) {
    if(typeof obj?.[key]!=="string"||!obj[key])return;
    const r=await enrichReferences(obj[key],resolve,refs);
    obj[key]=r.html;for(const k of Object.keys(totals))totals[k]+=r.stats[k]??0;
  }
  await field(source.system?.details,"publicNotes");
  await field(source.system?.details,"privateNotes");
  await field(source.system?.description,"value");
  for(const item of items) if(!item._stats?.compendiumSource) await field(item.system?.description,"value");
  return totals;
}

/** Enrich the actual text page written to Foundry, leaving media untouched.
 * If Markdown was transformed, use its rendered HTML as the authoritative source
 * so the Foundry editor cannot regenerate a stale, unenriched Markdown body.
 */
export async function enrichJournalPageReferences(page, resolve) {
  if (!page || page.type !== "text" || typeof page.text?.content !== "string") return page;
  const result = await enrichReferences(page.text.content, resolve);
  if (result.html === page.text.content) return page;
  const { markdown, ...text } = page.text;
  return { ...page, text: { ...text, format: 1, content: result.html } };
}
