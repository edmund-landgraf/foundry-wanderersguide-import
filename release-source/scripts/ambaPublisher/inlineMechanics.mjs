/** Native PF2e export mechanics: shared by AMBA and the installed Bridge.
 * Only occurrence-local rewrites. Never use this on saved AMBA source.
 */
const SKILLS="Perception Acrobatics Arcana Athletics Crafting Deception Diplomacy Intimidation Medicine Nature Occultism Performance Religion Society Stealth Survival Thievery".split(" ");
const SKILL=SKILLS.join("|"), SAVE="Reflex|Fortitude|Will";
const DAMAGE="bludgeoning|piercing|slashing|fire|cold|electricity|acid|sonic|mental|poison|bleed|vitality|void|spirit|force|air|earth|metal|precision|splash|untyped";
const UNIT="feet|foot|ft\\b|squares?|rounds?|minutes?|hours?|days?|weeks?|yards?|miles?|meters?|metres?|inches?|spaces?|gp\\b|sp\\b|cp\\b|pp\\b|xp\\b|ranks?|times?|percent|%|pounds?|lbs?\\b|bulk\\b";
const DIE="\\d+d(?:4|6|8|10|12)(?:\\s*[+-]\\s*\\d+)?";
const SEP="\\s*(?:,\\s*(?:(?:or|and)\\s+)?|/\\s*|\\s+(?:or|and)\\s+)";
const INLINE=new Set("b strong i em span u small mark s sub sup".split(" "));
const OPAQUE=new Set("a code pre script style textarea".split(" "));
const escape=s=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
function balanced(s,start,open,close){
  let depth=1;
  for(let i=start;i<s.length&&!/[\r\n]/.test(s[i]);i++){
    if(s[i]===open)depth++;
    else if(s[i]===close&&--depth===0)return i+1;
  }
  return -1;
}
export function nativeMarkerAt(s,start=0){
  const m=/^@([A-Za-z][\w-]*)\[|^\[\[/.exec(s.slice(start));
  if(!m)return null;
  const from=start+m[0].length;
  let end=balanced(s,from,"[","]");
  if(end<0)return null;
  const body=s.slice(from,end-1);
  if(!m[1]){if(s[end]!=="]")return null;end++;}
  let label;
  if(s[end]==="{"){
    const stop=balanced(s,end+1,"{","}");
    if(stop>0){label=s.slice(end+1,stop-1);end=stop;}
  }
  return {start,end,kind:m[1]?.toLowerCase()??"roll",body,label,raw:s.slice(start,end)};
}
export function checkIdentity(body){
  const options=new Map();let type="";
  for(const raw of String(body).split("|")){
    const part=raw.trim().toLowerCase();if(!part)continue;
    const at=part.indexOf(":");
    if(at<0){
      if(part==="basic")options.set("basic","true");
      else if(!type)type=part;
      else options.set(part,"true");
    }else{
      const key=part.slice(0,at),value=part.slice(at+1);
      if(key==="type")type=value;
      else if(key==="basic"){if(value==="true"||value==="1")options.set("basic","true");}
      else options.set(key,key==="dc"&&/^\d+$/.test(value)?String(Number(value)):value);
    }
  }
  return type+"|"+[...options].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+":"+v).join("|");
}
export function mechanicIdentity(marker){
  if(typeof marker==="string")marker=nativeMarkerAt(marker);
  if(!marker)return null;
  if(marker.kind==="check")return "check:"+checkIdentity(marker.body);
  if(marker.kind==="damage")return "damage:"+marker.body.toLowerCase().replace(/\s/g,"");
  if(marker.kind==="template")return "template:"+marker.body.toLowerCase().split("|").sort().join("|");
  return null;
}
export function adjacentMechanic(text,marker){
  const key=mechanicIdentity(marker);if(!key)return false;
  // Inline formatting is transparent, but links, blocks and attributed tags are not.
  let tail=text;
  for(;;){
    tail=tail.replace(/^(?:[\s,.;:]|<\/?(?:b|strong|i|em|span|u|small|mark|s|sub|sup)\s*>)+/i,"");
    const n=nativeMarkerAt(tail);
    if(!n||!mechanicIdentity(n))return false;
    if(mechanicIdentity(n)===key)return true;
    tail=tail.slice(n.end);
  }
}
function check(name,dc,basic=false){
  const slug=name.toLowerCase();
  return /^(reflex|fortitude|will|flat)$/.test(slug)
    ?"@Check[type:"+slug+"|dc:"+dc+(basic?"|basic:true":"")+"]"
    :"@Check["+slug+"|dc:"+dc+"]";
}
function damage(formula,type,persistent=false){
  const dice=formula.toLowerCase().replace(/\s/g,"");
  return "@Damage["+(/[+-]/.test(dice)?"("+dice+")":dice)+"["+(persistent?"persistent,":"")+type.toLowerCase()+"]]";
}
const patterns=[
  {explicitContext:true,re:/\bFort\.?(?:\s+save)?\s+DC\s*(\d{1,3})\b/gi,get:m=>check("fortitude",m[1])},
  {re:new RegExp("\\bRecall Knowledge\\b[^\\n.<]{0,120}?\\(([^)]+)\\)\\s*:?\\s*DC\\s*(\\d{1,3})\\b","gi"),group:"recall"},
  {re:new RegExp("\\b((?:"+SKILL+")(?:"+SEP+"(?:"+SKILL+"))+)(?:\\s+checks?)?(?:(?:\\s+|\\s*[—–]\\s*)DC\\s*(\\d{1,3})\\b|\\s*\\(\\s*DC\\s*(\\d{1,3})\\s*\\))","gi"),group:"skill"},
  {re:new RegExp("\\b(basic\\s+)?("+SAVE+")(?:\\s+save)?\\s*(?:\\(\\s*DC\\s*(\\d{1,3})\\s*\\)|\\s+(?:(?:against|at)\\s+)?DC\\s*(\\d{1,3})\\b)","gi"),get:m=>check(m[2],m[3]??m[4],!!m[1])},
  {re:new RegExp("\\bDC\\s*(\\d{1,3})\\s+(basic\\s+)?("+SAVE+")(?:\\s+save)?\\b","gi"),get:m=>check(m[3],m[1],!!m[2])},
  {re:/\b(?:DC\s*(\d{1,3})\s+flat check|flat check(?:\s+against)?\s+DC\s*(\d{1,3}))\b/gi,get:m=>check("flat",m[1]??m[2])},
  {re:new RegExp("\\b("+SKILL+")(?:\\s+check)?\\s*(?:\\(\\s*DC\\s*(\\d{1,3})\\s*\\)|(?:\\s+|\\s*[—–]\\s*)DC\\s*(\\d{1,3})\\b)","gi"),get:m=>check(m[1],m[2]??m[3])},
  {re:new RegExp("\\bDC\\s*(\\d{1,3})\\s+("+SKILL+")(?:\\s+check)?\\b","gi"),get:m=>check(m[2],m[1])},
  {implicit:true,re:new RegExp("\\b("+SKILL+")(?:\\s+check)?\\s+((?:[3-9]|[1-4]\\d|50))\\b(?!\\s*(?:"+UNIT+"))","gi"),get:m=>check(m[1],m[2])},
  {re:new RegExp("\\b(\\d+d\\d+(?:\\s*[+-]\\s*\\d+)?)(?:\\s+(persistent))?\\s+("+DAMAGE+")\\b(?:\\s+damage\\b)?","gi"),get:m=>damage(m[1],m[3],!!m[2])},
  {re:new RegExp("\\b("+DIE+")\\s+damage\\b","gi"),get:m=>damage(m[1],"untyped")},
  {implicit:true,re:new RegExp("\\b("+DIE+")(?!\\s*[+-]\\s*\\d)\\b(?!\\s*(?:persistent\\s+)?(?:damage|"+DAMAGE+")\\b)(?!\\s*(?:"+UNIT+"|hits?|strikes?|actions?|targets?))","gi"),get:m=>damage(m[1],"untyped")},
];
function ranges(s){
  const native=[];
  for(let i=0;i<s.length;i++){
    if(s[i]!=="@"&&s[i]!=="[")continue;
    const n=nativeMarkerAt(s,i);
    if(n){native.push(n);i=n.end-1;continue;}
    const md=/^\[[^\]\n]+\]\([^\n)]*\)/.exec(s.slice(i));
    if(md){native.push({start:i,end:i+md[0].length});i+=md[0].length-1;}
  }
  return native;
}
// PF2e renders the DC from the check parameters (with native visibility rules).
// Remove only a redundant DC in an otherwise standard check label. Leave custom
// labels, different numbers, roll options and non-check mechanics alone.
function standardCheckLabel(marker,label){
  const n=typeof marker==="string"?nativeMarkerAt(marker):marker;
  if(n?.kind!=="check"||!label)return label;
  const [type,...options]=checkIdentity(n.body).split("|");
  const dc=options.find(o=>/^dc:\d+$/.test(o))?.slice(3);
  if(!dc||!/^[a-z]+(?:-[a-z]+)*$/.test(type))return label;
  const name=type.replace(/-/g,"\\s+");
  const description=type==="flat"?"flat\\s+check":/^(fortitude|reflex|will)$/.test(type)
    ?"(?:basic\\s+)?"+name+"(?:\\s+save)?":name+"(?:\\s+check)?";
  const number="0*"+dc;
  const shapes=[
    new RegExp("^DC\\s*"+number+"\\s+("+description+")$","i"),
    new RegExp("^("+description+")\\s*(?:\\(\\s*DC\\s*"+number+"\\s*\\)|\\s+(?:(?:against|at)\\s+)?DC\\s*"+number+")$","i"),
    new RegExp("^("+description+")\\s*[—–]\\s*DC\\s*"+number+"$","i"),
    new RegExp("^("+description+")\\s+"+number+"$","i"),
  ];
  for(const re of shapes){const match=re.exec(label.trim());if(match)return match[1];}
  return label;
}
function rewriteRun(s,edit,explicitOnly=false){
  const native=ranges(s),chosen=[],used=new Set();
  const overlap=(a,b,items)=>items.some(n=>a<n.end&&b>n.start);
  for(const p of patterns){
    if((explicitOnly && p.implicit) || (!explicitOnly && p.explicitContext)) continue;
    for(const m of s.matchAll(p.re)){
      let start=m.index,end=start+m[0].length;
      if(p.group==="skill"&&/\bDC\s*\d+\s*$/i.test(s.slice(0,start))){
        const first=new RegExp("^(?:"+SKILL+")"+SEP,"i").exec(m[1]);
        if(first)start+=first[0].length;
      }
      if(overlap(start,end,native)||overlap(start,end,chosen))continue;
      const options=[];
      if(p.group){
        const base=m.index+m[0].indexOf(m[1]),dc=m[2]??m[3];
        const seen=new Set();
        const names=p.group==="recall"
          ? [...m[1].matchAll(new RegExp("(?:^|,\\s*|\\s+and\\s+|\\s+or\\s+)("+SKILL+")(?=\\s*(?:,|$|and\\b|or\\b))","gi"))].map(n=>({name:n[1],at:base+n.index+n[0].lastIndexOf(n[1])}))
          : [...m[1].matchAll(new RegExp("\\b(?:"+SKILL+")\\b","gi"))].map(n=>({name:n[0],at:base+n.index}));
        for(const n of [...names].reverse()){
          if(n.at<start||seen.has(n.name.toLowerCase()))continue;
          seen.add(n.name.toLowerCase());
          options.push({start:n.at,end:n.at+n.name.length,marker:check(n.name,dc)});
        }
      }else options.push({start,end,marker:p.get(m)});
      if(options.length)chosen.push({start,end,options});
    }
  }
  for(const match of chosen.sort((a,b)=>a.start-b.start)){
    let at=match.end;const nearby=[];
    for(;;){
      at+=(/^[\s,.;:]+/.exec(s.slice(at))?.[0].length??0);
      const n=native.find(n=>n.start===at&&mechanicIdentity(n));
      if(!n||used.has(n))break;
      nearby.push(n);at=n.end;
    }
    for(const option of match.options){
      const label=s.slice(option.start,option.end);
      const key=mechanicIdentity(option.marker);
      const same=nearby.filter(n=>mechanicIdentity(n)===key&&!used.has(n));
      const norm=v=>v.replace(/\s+/g," ").trim().toLowerCase();
      const removable=same.filter(n=>!n.label||norm(standardCheckLabel(n,n.label))===norm(standardCheckLabel(option.marker,label))||
        (match.options.length>1&&norm(n.label)===norm(label+" DC "+(/\|dc:(\d+)/.exec(option.marker)?.[1]??""))));
      // A custom label may carry information: preserve it, and don't add another equivalent roll.
      if(same.some(n=>!removable.includes(n))){same.forEach(n=>used.add(n));continue;}
      const prior=removable[0];
      const marker=prior?"@"+(prior.kind==="check"?"Check":"Damage")+"["+prior.body+"]":option.marker;
      edit(option.start,option.end,marker+"{"+escape(standardCheckLabel(marker,label))+"}");
      for(const n of removable){
        used.add(n);let left=n.start;
        while(left>match.end&&/\s/.test(s[left-1]))left--;
        edit(left,n.end,"");
      }
    }
  }
  // A labeled control followed directly by an equivalent unlabeled control
  // is the legacy append pattern. Keep independently labeled controls.
  for (let i=0;i+1<native.length;i++){
    const first=native[i],second=native[i+1];
    const key=mechanicIdentity(first);
    if(!key||!first.label||second.label||used.has(first)||used.has(second))continue;
    if(mechanicIdentity(second)!==key||!/^[\s]+$/.test(s.slice(first.end,second.start)))continue;
    edit(first.end,second.end,"");used.add(second);
    // Remove an uninterrupted run, but never cross punctuation or prose.
    while(i+2<native.length){
      const next=native[i+2],previous=native[i+1];
      if(next.label||used.has(next)||mechanicIdentity(next)!==key||!/^\s+$/.test(s.slice(previous.end,next.start)))break;
      edit(previous.end,next.end,"");used.add(next);i++;
    }
  }
  // Existing exported markers also pass through this shared enricher. Edit only
  // the redundant part of their labels so inline formatting survives republish.
  for(const n of native){
    if(used.has(n)||n.kind!=="check"||!n.label)continue;
    const label=standardCheckLabel(n,n.label);
    if(label===n.label)continue;
    const start=n.end-n.label.length-1, offset=n.label.indexOf(label);
    if(offset<0)continue;
    edit(start,start+offset,"");
    edit(start+offset+label.length,n.end-1,"");
  }
}
const TAG=/<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z][\w:-]*(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>|<![^>]*>/g;
function enrichMechanicsInRuns(html,{explicitOnly=false}={}){
  if(typeof html!=="string"||!html)return html;
  let visible="",units=[],cursor=0,opaque="";
  const boundaries=[],edits=[];
  const append=(part,offset)=>{
    const last=units.at(-1);
    if(last&&/\w$/.test(visible)&&/^\w/.test(part)&&/^<\/[^>]+>\s*<[^/][^>]*>$/.test(html.slice(last.end,offset))){
      visible+=" ";units.push({start:offset,end:offset});
    }
    for(const ch of part.matchAll(/&mdash;|&ndash;|&#8212;|&#8211;|&#x201[34];|&nbsp;|&#160;|&#x[aA]0;|&amp;|&lt;|&gt;|&quot;|&#39;|[\s\S]/gi)){
      const t=ch[0],v=t.length===1?t:({"&mdash;":"—","&ndash;":"–","&#8212;":"—","&#8211;":"–","&#x2014;":"—","&#x2013;":"–","&amp;":"&","&lt;":"<","&gt;":">","&quot;":'"',"&#39;":"'"}[t.toLowerCase()]??" ");
      visible+=v;units.push({start:offset+ch.index,end:offset+ch.index+t.length});
    }
  };
  const edit=(start,end,value)=>{
    if(start>=end)return;
    let first=units[start].start,last=units[start].end;
    for(let i=start+1;i<end;i++){
      if(units[i].start>last){edits.push({start:first,end:last,value});value="";first=units[i].start;}
      last=units[i].end;
    }
    edits.push({start:first,end:last,value});
  };
  const flush=()=>{rewriteRun(visible,edit,explicitOnly);visible="";units=[];};
  for(const m of html.matchAll(TAG)){
    const tag=m[0],at=m.index,name=/^<\/?([\w:-]+)/.exec(tag)?.[1]?.toLowerCase()??"",closing=tag.startsWith("</");
    if(!opaque)append(html.slice(cursor,at),cursor);
    if(opaque){if(closing&&name===opaque)opaque="";}
    else{
      const boundary=!INLINE.has(name)||(!closing&&/^<[\w:-]+\s+[^>]*\S/.test(tag))||(closing&&boundaries.includes(name));
      if(boundary)flush();
      if(!closing&&boundary&&INLINE.has(name)&&!/\/>$/.test(tag))boundaries.push(name);
      if(closing&&boundaries.includes(name))boundaries.splice(boundaries.lastIndexOf(name),1);
      if(!closing&&OPAQUE.has(name))opaque=name;
    }
    cursor=at+tag.length;
  }
  if(!opaque)append(html.slice(cursor),cursor);
  flush();
  let out="";cursor=0;
  for(const e of edits.sort((a,b)=>a.start-b.start)){
    if(e.start<cursor)continue;
    out+=html.slice(cursor,e.start)+e.value;cursor=e.end;
  }
  return out+html.slice(cursor);
}

// Pair only explicit, unambiguous skill/DC columns within a single flat table.
// Never join arbitrary neighboring cells, infer a Lore specialty, or change
// the displayed DC column. Work in the skill cell so native pipes stay inside it.
function skillCellParts(inner){
  const paragraph=/^(\s*<p\s*>)([\s\S]*?)(<\/p\s*>\s*)$/i.exec(inner);
  return paragraph?{prefix:paragraph[1],body:paragraph[2],suffix:paragraph[3]}:{prefix:"",body:inner,suffix:""};
}
function plainSkillCell(inner){
  const plain=skillCellParts(inner).body.replace(/<\/?(?:b|strong|i|em|span|u|small|mark|s|sub|sup)\s*>/gi,"");
  if(/[<>]/.test(plain))return null;
  return plain.replace(/&nbsp;|&#160;|&#xa0;/gi," ").trim();
}
const TABLE_SKILL=/^(?:skill|skills|check|checks|skill checks?)$/i;
const TABLE_DC=/^(?:dc|check dc|difficulty class)$/i;
const SKILL_CELL=new RegExp("^(?:"+SKILL+")(?:"+SEP+"(?:"+SKILL+"))*(?:\\s+check)?$","i");
function enrichFlatSkillTable(table,options){
  // Complex layouts, nested tables and comments are intentionally not inferred.
  if(/<!--|<(?:table)\b[^>]*>[\s\S]*?<table\b|\b(?:rowspan|colspan)\s*=/i.test(table))return table;
  const rowRe=/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi;
  const cellRe=/<(th|td)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  let header=null;
  return table.replace(rowRe,row=>{
    const cells=[...row.matchAll(cellRe)];
    if(!cells.length)return row;
    // Do not count cell-like text inside protected markup as real columns.
    if(/<(?:code|pre|script|style|textarea)\b/i.test(row))return row;
    if(cells.every(c=>c[1].toLowerCase()==="th")){
      const labels=cells.map(c=>plainSkillCell(c[2])??"");
      const skills=labels.flatMap((s,i)=>TABLE_SKILL.test(s)?[i]:[]);
      const dcs=labels.flatMap((s,i)=>TABLE_DC.test(s)?[i]:[]);
      header=skills.length===1&&dcs.length===1?{skill:skills[0],dc:dcs[0],length:cells.length}:null;
      return row;
    }
    if(!header||cells.length!==header.length||cells.some(c=>c[1].toLowerCase()!=="td"))return row;
    const skill=cells[header.skill], dcCell=cells[header.dc];
    const name=plainSkillCell(skill[2]), dcText=plainSkillCell(dcCell[2]);
    const dc=dcText?.match(/^(?:DC\s*)?(\d{1,3})$/i)?.[1];
    if(!dc||!name||!SKILL_CELL.test(name))return row;
    const parts=skillCellParts(skill[2]), suffix=" DC "+dc;
    let enriched=enrichMechanicsInRuns(parts.body+suffix,options);
    if(!enriched.includes("@Check["))return row;
    if(enriched.endsWith(suffix))enriched=enriched.slice(0,-suffix.length);
    enriched=parts.prefix+enriched+parts.suffix;
    const opening=skill[0].indexOf(">")+1;
    const at=skill.index+opening;
    return row.slice(0,at)+enriched+row.slice(at+skill[2].length);
  });
}

function enrichSkillDcTables(html,options){
  const edits=[];
  let depth=0,start=0,opaque="",nested=false;
  for(const match of html.matchAll(TAG)){
    const tag=match[0],name=/^<\/?([\w:-]+)/.exec(tag)?.[1]?.toLowerCase()??"";
    const closing=tag.startsWith("</");
    if(opaque){if(closing&&name===opaque)opaque="";continue;}
    if(!closing&&OPAQUE.has(name)){opaque=name;continue;}
    if(name!=="table")continue;
    if(!closing){
      if(!depth){start=match.index;nested=false;}else nested=true;
      depth++;
    }else if(depth&&!--depth&&!nested){
      const end=match.index+tag.length,table=html.slice(start,end);
      const next=enrichFlatSkillTable(table,options);
      if(next!==table)edits.push({start,end,next});
    }
  }
  for(const e of edits.reverse())html=html.slice(0,e.start)+e.next+html.slice(e.end);
  return html;
}

export function enrichFoundryMechanics(html,options={}){
  if(typeof html!=="string"||!html)return html;
  return enrichSkillDcTables(enrichMechanicsInRuns(html,options),options);
}

export function splitFoundryTableCells(row){
  const cells=[];let start=0;
  for(let i=0;i<row.length;i++){
    if(row[i]==="@"||row[i]==="["){
      const n=nativeMarkerAt(row,i);if(n){i=n.end-1;continue;}
    }
    if(row[i]==="\\"&&row[i+1]==="|"){i++;continue;}
    if(row[i]==="|"){cells.push(row.slice(start,i).trim());start=i+1;}
  }
  cells.push(row.slice(start).trim());return cells;
}
