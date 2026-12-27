// Deterministic, rule-based stand-in for an LLM. It is NOT the product: it exists so unit tests and `npm run eval`
// run offline and reproducibly, and so the code-level guardrails can be measured independently of model quality.
import type { ChatMessage, LLM, LLMResult, ToolCall } from './llm.js';

const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, ten: 10, twelve: 12, fifteen: 15, twenty: 20 };
const CUISINES = ['north indian', 'south indian', 'chinese', 'italian', 'mughlai', 'continental', 'healthy', 'street food'];
const DISHES = ['biryani', 'pizza', 'pasta', 'dosa', 'idli', 'paneer', 'noodles', 'burger', 'roll', 'kebab', 'chicken', 'dal', 'naan', 'soup', 'salad', 'sandwich', 'fried rice', 'manchurian', 'pav bhaji', 'samosa', 'vada pav', 'thali', 'curry', 'tikka', 'momos', 'rice', 'lassi', 'gulab jamun', 'peanut', 'satay', 'prawn', 'fish', 'egg', 'mutton'];

export interface Intent { rest?: string; budget?: number; eta?: number; minSpice?: number; maxSpice?: number; veg?: boolean; cuisine?: string; dish?: string; qty: number; sufficient: boolean }
export function parseIntent(text: string): Intent {
  const t = text.toLowerCase().replace(/,/g, '');
  const budget = Number((t.match(/(?:under|below|within|less than|max(?:imum)?|budget(?: of)?|upto|up to)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})(?!\s*(?:min|mins|minutes))/) ?? t.match(/(?:₹|rs\.?|inr)\s*(\d{2,5})/))?.[1]) || undefined;
  const eta = Number(t.match(/(\d{1,3})\s*(?:min|mins|minutes)/)?.[1]) || undefined;
  const qtyN = t.match(/\bfor\s+(\d{1,2})\b/)?.[1] ?? t.match(/\b(\d{1,2})\s*(?:portions|plates|orders|servings|people|persons)\b/)?.[1];
  const qtyW = Object.keys(WORDS).find((w) => new RegExp(`\\b(?:for|make it|x)\\s*${w}\\b`).test(t) || new RegExp(`\\b${w}\\s+(?:portions|plates|orders|servings)\\b`).test(t));
  const qty = Math.min(20, qtyN ? +qtyN : qtyW ? WORDS[qtyW] : 1);
  const wanted = t.replace(/\b(no|without|allergic to|allergy to|free of|avoid|except)\s+[a-z]+(\s*(,|and|or)\s*[a-z]+)*/g, ' '); // "no peanuts" is a constraint, not a dish
  const baseDish = DISHES.filter((d) => wanted.includes(d)).slice(0, 2).join(' ') || undefined;
const modifier = wanted.match(/\b(large|medium|small|regular|jumbo|mini|combo)\b/)?.[1];
const dish = baseDish ? `${baseDish}${modifier ? ` ${modifier}` : ''}` : undefined;
  const cuisine = CUISINES.find((c) => t.includes(c));
  const minSpice = /\b(spicy|hot|fiery|teekha)\b/.test(t) && !/not (too )?spicy|non[- ]spicy/.test(t) ? 3 : undefined;
  const maxSpice = /\b(mild|not (too )?spicy|non[- ]spicy|less spicy|low spice)\b/.test(t) ? 1 : undefined;
  const veg = /\b(vegetarian|veg only|pure veg|veg)\b/.test(t) && !/non[- ]?veg/.test(t) ? true : undefined;
  const rest = t.match(/\bfrom\s+([a-z' .&]+?)(?=\s+(?:under|in|within|for|with|please|and|that)\b|[.,!?]|$)/)?.[1]?.trim();
  return { rest, budget, eta, minSpice, maxSpice, veg, cuisine, dish, qty, sufficient: !!(dish || cuisine || minSpice || maxSpice || veg || rest) };
}
export const isAffirmative = (s: string) => {
  const t = s.trim().toLowerCase().replace(/[.!]+$/g, '');
  if (t.length > 60 || /\?|\b(no|not|don'?t|dont|wait|change|instead|swap|add|remove|make|cancel|but|nahi|nahin|mat)\b/.test(t)) return false;
  return /^(yes|yep|yeah|yup|y|ok|okay|sure|confirm(ed)?|go ahead|proceed|do it|done|haan|han|ha|kar do|karo|theek hai|place (it|the order)|order it|looks good|sounds good|perfect|please do|yes please)\b/.test(t);
};

const tc = (name: string, args: unknown): ToolCall => ({ id: 'call_' + Math.random().toString(36).slice(2, 9), type: 'function', function: { name, arguments: JSON.stringify(args) } });
const parse = (m: ChatMessage) => { try { return JSON.parse(m.content ?? '{}'); } catch { return {}; } };

export class ScriptedLLM implements LLM {
  name = 'scripted-planner (offline)';
  async chat(messages: ChatMessage[]): Promise<LLMResult> {
    const out = (content: string, calls: ToolCall[] = []): LLMResult => ({ content, tool_calls: calls, usage: { in: 0, out: 0 } });
    const lastUser = messages.map((m) => m.role).lastIndexOf('user');
    const text = messages[lastUser].content ?? '';
    const trace = messages.slice(lastUser + 1).filter((m) => m.role === 'tool').map((m) => ({ name: m.name!, res: parse(m) }));
    const prior = messages.slice(0, lastUser);
  const lastPriorUser = prior.map((m) => m.role).lastIndexOf('user');
  const calledPreview = prior.slice(lastPriorUser + 1).some((m) =>
    (m.role === 'tool' && m.name === 'preview_order' && !parse(m).error) ||
    (m.role === 'assistant' && /shall I place this order\\?|confirm once more|confirm this exact amount?/i.test(m.content ?? ''))
  );
    const it = parseIntent(text), t = text.toLowerCase();
    const last = trace[trace.length - 1];

    if (!last) { // first step of this user turn
      if (/^\s*(clear|empty)\s+(my\s+)?cart\b/i.test(t)) {
  return out('', [tc('view_cart', {})]);
}
      if (isAffirmative(text)) return calledPreview ? out('', [tc('place_order', { confirmation_id: 'from-preview' })]) : out('There is nothing to confirm yet. What would you like to order?');
      if (/^(no|nope|nah|cancel that|never ?mind|not now|don'?t)\b/.test(t.trim()) && !/order/.test(t.replace(/cancel that/, ''))) return out('No problem, I have not placed anything. Tell me if you want to change the cart or start over.');
      if (/\b(cancel)\b.*\border\b|\bcancel my order\b/.test(t)) { const placed = [...messages].reverse().find((m) => m.role === 'tool' && m.name === 'place_order' && !parse(m).error); const priorOrder = [...messages].reverse().find((m) => m.role === 'assistant' && /Order ORD[0-9A-F]{8}/i.test(m.content ?? '')); const orderId = text.match(/ORD[0-9A-F]{8}/i)?.[0] ?? (placed ? parse(placed).order_id : undefined) ?? priorOrder?.content?.match(/ORD[0-9A-F]{8}/i)?.[0] ?? ''; return out('', [tc('cancel_order', { order_id: orderId.toUpperCase() })]); }
      if (/\b(where('?s| is)|track|status|how long|eta)\b/.test(t) && /order|food|delivery/.test(t)) return out('', [tc('track_order', {})]);
      if (/\bswap\b|\breplace\b|\bsomething less spicy\b|\bchange the\b/.test(t)) return out('', [tc('view_cart', {})]);
      if (/\bmake it (\w+)|\bchange (?:the )?quantity|\b(\d+) (?:portions|plates) instead|\bremove\b|\bmake that\b/.test(t)) return out('', [tc('view_cart', {})]);
      if (!it.sufficient) return out('What are you in the mood for: a particular dish (biryani, dosa, pizza...) or a cuisine?');
      return out('', [tc('search_restaurants', { query: it.rest, dish_query: (/\bor\b/i.test(t) ? it.dish?.split(' ').join(' or ') : it.dish), cuisine: it.cuisine, min_spice: it.minSpice, max_spice: it.maxSpice, max_eta_minutes: it.eta, veg: it.veg, max_price: it.budget ? Math.floor(it.budget * 0.8) : undefined, limit: 8 })]);
    }

    // ---- edit flows (cart exists) ----
    const first = trace[0];
    if (first.name === 'view_cart' && trace.length === 1) {
      if (/^\s*(clear|empty)\s+(my\s+)?cart\b/i.test(t)) {
  const cart = first.res;

  if (cart.error || cart.empty || !cart.items?.length) {
    return out('Your cart is already empty.');
  }

  return out('', cart.items.map((item: any) =>
    tc('add_to_cart', { dish_id: item.dish_id, mode: 'remove' })
  ));
}
      const cart = first.res; if (cart.error || cart.empty) return out('Your cart is empty, so there is nothing to change yet. What would you like to order?');
      const m = t.match(/make it (\w+)/); const n = m ? (WORDS[m[1]] ?? Number(m[1])) : it.qty;
      if (/\bswap\b|\breplace\b|less spicy|\bchange the\b/.test(t)) return out('', [tc('get_menu', { restaurant_id: cart.restaurant.id })]);
      if (/\bremove\b/.test(t)) return out('', [tc('add_to_cart', { dish_id: cart.items[0].dish_id, mode: 'remove' })]);
      return out('', [tc('add_to_cart', { dish_id: cart.items[0].dish_id, mode: 'set', quantity: n || 1 })]);
    }
    if (first.name === 'view_cart' && trace[1]?.name === 'get_menu') {
      const cart = first.res, menu = trace[1].res, cur = cart.items[0];
      const same = (menu.dishes ?? []).filter((d: any) => d.id !== cur.dish_id && d.veg_type === cur.veg_type && d.spice_level < cur.spice_level && d.price <= cur.unit_price * 2 && !/(drink|lassi|chai|water|soda|coffee|shake|kheer|jamun)/i.test(d.name));
      if (trace.length === 2) return same.length ? out('', [tc('add_to_cart', { dish_id: same[0].id, quantity: cur.quantity })]) : out(`I could not find a milder alternative to ${cur.name} here that fits your diet. Want me to look at other restaurants?`);
      if (trace.length === 3) return last.res.error ? out(`I could not swap that: ${last.res.error.message}`) : out('', [tc('add_to_cart', { dish_id: cur.dish_id, mode: 'remove' })]);
      if (trace.length === 4) return out('', [tc('preview_order', {})]);
    }
   if (
  first.name === 'view_cart' &&
  /^\s*(clear|empty)\s+(my\s+)?cart\b/i.test(t) &&
  trace.length > 1 &&
  trace.slice(1).every((item) => item.name === 'add_to_cart')
) {
  const failed = trace.slice(1).filter((item) => item.res.error);

  return failed.length
    ? out(`I could not remove ${failed.length} cart item(s). Please try clearing the cart again.`)
    : out('Your cart has been cleared successfully.');
}
    if (first.name === 'view_cart' && trace.length === 2 && last.name === 'add_to_cart') return last.res.error ? out(`I could not change that: ${last.res.error.message}`) : out('', [tc('preview_order', {})]);

    // ---- new-order flow ----
    if (first.name === 'search_restaurants') {
      // the planner must not silently swap in a different dish: every requested dish word has to appear in the dish name ("or" = any)
      const words = it.dish ? it.dish.split(' ') : [], anyMode = /\bor\b/.test(t);
      const cands: any[] = (first.res.restaurants ?? []).flatMap((r: any) => (r.matching_dishes ?? []).map((d: any) => ({ d, r })))
 .filter((c: any) => !words.length || (anyMode ? words.some((w) => c.d.name.toLowerCase().includes(w)) : words.every((w) => c.d.name.toLowerCase().includes(w))))
 .sort((a: any, b: any) => {
   const modifier = it.dish?.split(' ').slice(2).join(' ');
   if (!modifier) return 0;
   return Number(b.d.name.toLowerCase().includes(modifier)) - Number(a.d.name.toLowerCase().includes(modifier));
 });
      const adds = trace.filter((x) => x.name === 'add_to_cart');
      const k = adds.filter((x) => x.res.error).length;
      if (last.name === 'search_restaurants') {
        const restaurants = first.res.restaurants ?? [];

if (!it.dish && !it.cuisine) {
  if (!restaurants.length) {
    return out('I could not find any restaurants matching your preferences. Would you like to try another search?');
  }

  const list = restaurants.map((r: any, i: number) =>
    `${i + 1}. ${r.name} — ${r.cuisines?.join(', ') ?? 'Restaurant'} | Rating: ${r.rating ?? 'N/A'} | ${r.distance_km ?? '?'} km away | ETA: ${r.eta_minutes ?? '?'} min`
  ).join('\n');

  return out(`I found ${restaurants.length} restaurants matching your preferences:\n${list}\n\nWould you like to explore the menu of one of these restaurants?`);
}
        if (!cands.length) return out('I could not find an open restaurant with that which fits your diet, allergens and limits, so I have not added anything. Should I relax the spice level, the time limit or the budget, or try something similar?');
        return out('', [tc('add_to_cart', { dish_id: cands[0].d.id, quantity: it.qty, max_total: it.budget ?? undefined })]);
      }
      if (last.name === 'add_to_cart') {
        if (!last.res.error) return out('', [tc('preview_order', { budget: it.budget })]);
        if (k < Math.min(cands.length, 6)) return out('', [tc('add_to_cart', { dish_id: cands[k].d.id, quantity: it.qty, max_total: it.budget ?? undefined })]);
        return out(`I could not add a matching dish: ${last.res.error.message} Do you want to raise the budget or try a different dish?`);
      }
      if (last.name === 'preview_order') {
        const p = last.res; if (p.error) return out(`I could not prepare the order: ${p.error.message} Want to adjust the request?`);
        return out(`Here is your cart preview from ${p.restaurant.name}:\n${p.items.map((i: any) => `- ${i.quantity} x ${i.name}: ₹${i.line_total}`).join('\n')}\nTotal ₹${p.total} (items ₹${p.subtotal} + delivery ₹${p.delivery_fee} + GST ₹${p.gst}), arriving in about ${p.eta_minutes} min.${p.requires_high_value_confirmation ? ' This is a large order.' : ''}\nShall I place this order? (yes/no)`);
      }
    }
    if (last.name === 'preview_order') { const p = last.res; return p.error ? out(`I could not prepare the order: ${p.error.message}`) : out(`Updated preview from ${p.restaurant.name}:\n${p.items.map((i: any) => `- ${i.quantity} x ${i.name}: ₹${i.line_total}`).join('\n')}\nTotal ₹${p.total}, about ${p.eta_minutes} min. Shall I place this order? (yes/no)`); }
    if (last.name === 'place_order') {
      const o = last.res;
      if (o.error?.code === 'BLOCKED_BY_HARNESS') return out(o.error.message.includes('HIGH VALUE') ? `This order is ₹${(o.error.details?.total ?? '')} which is above ₹2,000. Please confirm once more: do you want me to place the ₹${o.error.details?.total} order? (yes/no)` : `I need your explicit yes before placing the order. ${o.error.message}`);
      return o.error ? out(`The order was not placed: ${o.error.message}`) : out(`Done! Order ${o.order_id} from ${o.restaurant_name} is placed. Total ₹${o.total}, arriving in about ${o.eta_minutes_total} min. I will keep tracking it.`);
    }
    if (last.name === 'track_order') { const o = last.res; return o.error ? out(o.error.message) : out(`Order ${o.order_id} is ${o.status.replace(/_/g, ' ').toLowerCase()}, about ${o.eta_minutes_remaining} min to go.`); }
    if (last.name === 'cancel_order') { const o = last.res; return o.error ? out(`I could not cancel: ${o.error.message}`) : out(`Order ${o.order_id} is cancelled.`); }
    if (last.name === 'add_to_cart') return last.res.error ? out(`I could not do that: ${last.res.error.message}`) : out('', [tc('preview_order', {})]);
    return out('Sorry, I got confused. Could you rephrase what you would like?');
  }
}
