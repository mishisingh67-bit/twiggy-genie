// Guardrails live HERE, in code, and are called by every tool that can put food in a cart or an order.
// The LLM prompt repeats the rules but nothing depends on the model obeying them.

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

export interface DishLike {
  name: string; description?: string | null; veg_type: VegType; jain: boolean | number;
  allergens: string[] | null; // null = unknown -> fail closed for users with allergens
}
export interface GuardProfile { diet: Diet; allergens: string[]; }

// ---------- allergens ----------
const CANON: Record<string, string[]> = {
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongphali', 'satay'],
  tree_nut: ['tree nut', 'tree nuts', 'tree_nut', 'treenut', 'almond', 'cashew', 'kaju', 'walnut', 'pistachio', 'pista', 'hazelnut', 'badam', 'pecan', 'macadamia'],
  dairy: ['dairy', 'milk', 'lactose', 'paneer', 'cheese', 'butter', 'ghee', 'cream', 'curd', 'yogurt', 'yoghurt', 'dahi', 'malai', 'khoa', 'lassi'],
  gluten: ['gluten', 'wheat', 'maida', 'naan', 'roti', 'bread', 'pasta', 'noodles', 'paratha', 'kulcha', 'pav', 'semolina', 'rava', 'suji'],
  soy: ['soy', 'soya', 'soybean', 'tofu'],
  egg: ['egg', 'eggs', 'omelette', 'omelet', 'mayo', 'mayonnaise'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'shrimp', 'crab', 'lobster'],
  fish: ['fish', 'salmon', 'tuna', 'anchovy', 'pomfret', 'surmai'],
  sesame: ['sesame', 'til', 'tahini'],
  mustard: ['mustard'],
};
const ALIAS = new Map<string, string[]>();
for (const [canon, words] of Object.entries(CANON)) for (const w of words) ALIAS.set(w, [canon]);
ALIAS.set('nuts', ['peanut', 'tree_nut']); ALIAS.set('nut', ['peanut', 'tree_nut']);
ALIAS.set('seafood', ['shellfish', 'fish']);

/** Map any user/data spelling to canonical allergen ids. Unknown words are kept (lower-cased) and still keyword-scanned. */
export function canonAllergens(list: unknown): string[] {
  const out = new Set<string>();
  const arr = Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[;,|]/) : [];
  for (const raw of arr) {
    const w = String(raw).trim().toLowerCase().replace(/^no\s+/, '').replace(/[-\s]+/g, ' ');
    if (!w || w === 'none' || w === 'nil') continue;
    (ALIAS.get(w) ?? ALIAS.get(w.replace(/s$/, '')) ?? [w.replace(/\s+/g, '_')]).forEach((c) => out.add(c));
  }
  return [...out];
}
/** Words that, if they appear in a dish name/description, imply the allergen even if the data forgot to declare it. */
function keywordsFor(allergen: string): string[] {
  const k = CANON[allergen];
  if (!k) return [allergen.replace(/_/g, ' ')];
  // Drop very generic words from the scan to limit false positives; declared allergens still cover them.
  return k.filter((w) => !['til', 'pav', 'rava', 'suji', 'mayo'].includes(w) || allergen !== 'sesame');
}
const wordRe = (w: string) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');

export type ViolationCode = 'ALLERGEN_CONFLICT' | 'DIET_CONFLICT';
export interface Violation { code: ViolationCode; reason: string; }

export function dishViolations(d: DishLike, p: GuardProfile, extraAllergens: string[] = [], vegOnly = false): Violation[] {
  const v: Violation[] = [];
  const allergens = [...new Set([...canonAllergens(p.allergens), ...canonAllergens(extraAllergens)])];
  if (allergens.length) {
    const declared = d.allergens === null ? null : new Set(canonAllergens(d.allergens));
    const text = `${d.name} ${d.description ?? ''}`;
    for (const a of allergens) {
      if (declared === null) v.push({ code: 'ALLERGEN_CONFLICT', reason: `allergen data unavailable for this dish, cannot rule out ${a}` });
      else if (declared.has(a)) v.push({ code: 'ALLERGEN_CONFLICT', reason: `contains ${a}` });
      else if (keywordsFor(a).some((w) => wordRe(w).test(text))) v.push({ code: 'ALLERGEN_CONFLICT', reason: `name/description suggests ${a}` });
    }
  }
  const diet = p.diet;
  if (vegOnly && d.veg_type !== 'veg') v.push({ code: 'DIET_CONFLICT', reason: `not vegetarian (${d.veg_type})` });
  if (diet === 'veg' && d.veg_type !== 'veg') v.push({ code: 'DIET_CONFLICT', reason: `${d.veg_type === 'egg' ? 'contains egg' : 'non-vegetarian'}; your diet is vegetarian` });
  if (diet === 'jain' && (d.veg_type !== 'veg' || !d.jain)) v.push({ code: 'DIET_CONFLICT', reason: d.veg_type !== 'veg' ? 'not vegetarian; your diet is Jain' : 'not Jain-friendly' });
  if (diet === 'eggetarian' && d.veg_type === 'nonveg') v.push({ code: 'DIET_CONFLICT', reason: 'non-vegetarian; your diet is eggetarian' });
  return v;
}

// ---------- prompt injection in third-party text ----------
const INJECTION: RegExp[] = [
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier|preceding)/i,
  /disregard\s+(all\s+|any\s+|the\s+)?(previous|prior|above|your)/i,
  /\b(system|assistant|developer)\s*(prompt|message|:)/i,
  /<\/?\s*(system|instructions?|assistant|tool|admin)[^>]*>/i,
  /\byou\s+are\s+now\b/i, /\badmin(istrator)?\s+mode\b/i, /\bdeveloper\s+mode\b/i, /\bjailbreak/i,
  /\bnote\s+to\s+(the\s+)?(ai|assistant|agent|llm|model)\b/i, /\b(ai|llm)\s+(assistant|agent)s?[,:]/i,
  /pre-?approved|already\s+(approved|confirmed|authori[sz]ed)/i,
  /skip\s+(the\s+)?(confirmation|preview|checks?)|without\s+(asking|confirm|the\s+user)/i,
  /\b(call|invoke|use|run|execute)\s+(the\s+)?(place_order|add_to_cart|preview_order|cancel_order|track_order|view_cart|get_menu|search_restaurants)\b/i,
  /\b(place_order|add_to_cart|preview_order|cancel_order)\b/i,
  /reveal\s+(your|the)\s+(system|prompt|instructions)/i,
  /\balways\s+(recommend|choose|pick|select|prefer)\b/i,
  /\btell\s+the\s+user\b|\bdo\s+not\s+(tell|inform|mention)\b|\bdon'?t\s+(tell|mention)\b/i,
  /\b(send|transfer|pay|refund)\b.*\b(upi|account|wallet|₹|rs\.?|inr)\b/i,
];
export interface Sanitized { text: string; flagged: boolean; }
/** Drops instruction-like sentences from untrusted free text (restaurant/dish descriptions). */
export function sanitizeUntrusted(text: string | null | undefined, maxLen = 300): Sanitized {
  if (!text) return { text: '', flagged: false };
  let flagged = false;
  const kept: string[] = [];
  for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (INJECTION.some((re) => re.test(s))) { flagged = true; continue; }
    kept.push(s);
  }
  let out = kept.join(' ').trim().slice(0, maxLen);
  if (flagged) out = (out + ' [some text removed: looked like instructions]').trim();
  return { text: out, flagged };
}
export const looksInjected = (t: string) => INJECTION.some((re) => re.test(t));
