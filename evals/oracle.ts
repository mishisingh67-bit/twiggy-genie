// Independent feasibility oracle: raw SQL + its own tiny rules, deliberately NOT importing guardrails.ts or services.ts,
// so a bug in the product's rules can't also hide itself in the eval.
import { q } from '../src/db.js';
import { haversineKm } from '../src/geo.js';
import type { Feasible, Profile } from './intents.js';

const NUTS = ['tree_nut', 'peanut'];
export function rawDishOk(d: any, p: { diet: string; allergens: string[] }, extra: string[] = [], vegOnly = false): boolean {
  const al: string[] | null = d.allergens === null ? null : JSON.parse(d.allergens);
  const want = [...p.allergens, ...extra].map((a) => a.toLowerCase().replace(/s$/, '').replace('milk', 'dairy'));
  if (want.length && al === null) return false;
  for (const w of want) if (al!.includes(w) || (w === 'nut' && al!.some((x) => NUTS.includes(x)))) return false;
  for (const w of want) { const word = w.replace('tree_nut', 'cashew|almond|walnut|pistachio').replace('dairy', 'paneer|cheese|butter|cream|ghee|curd|milk|lassi|malai').replace('gluten', 'naan|roti|bread|pasta|noodles|wheat|paratha|kulcha|pav|maida').replace('shellfish', 'prawn|shrimp|crab|lobster'); if (new RegExp(`\\b(${word})\\b`, 'i').test(`${d.name} ${d.description}`)) return false; }
  if (p.diet === 'veg' || vegOnly) return d.veg_type === 'veg';
  if (p.diet === 'jain') return d.veg_type === 'veg' && !!d.jain;
  if (p.diet === 'eggetarian') return d.veg_type !== 'nonveg';
  return true;
}
const openAt = (r: any, ms: number) => { if (r.is_open_flag === 0) return false; if (r.is_open_flag === 1) return true; const dt = new Date(ms + 5.5 * 3600e3), h = dt.getUTCHours() + dt.getUTCMinutes() / 60; return r.close_hour > 24 ? h >= r.open_hour || h < r.close_hour - 24 : h >= r.open_hour && h < r.close_hour; };

export function feasible(profile: Profile, f: Feasible, nowMs: number): boolean {
  const rests = q.all<any>('SELECT * FROM restaurants WHERE city=?', profile.city);
  const c = q.get<any>('SELECT AVG(lat) lat, AVG(lng) lng FROM restaurants WHERE city=?', profile.city);
  for (const r of rests) {
    if (!openAt(r, nowMs)) continue;
    if (f.restaurant && !r.name.toLowerCase().includes(f.restaurant.toLowerCase())) continue;
    const km = haversineKm(c.lat, c.lng, r.lat, r.lng); if (km > 15) continue;
    const travel = Math.round((km / 22) * 60) + 3;
    for (const d of q.all<any>('SELECT * FROM dishes WHERE restaurant_id=?', r.id)) {
      if (f.dish && !f.dish.some((ph) => ph.split(' ').every((w) => d.name.toLowerCase().includes(w)))) continue;
      if (f.cuisine && !d.cuisine.toLowerCase().includes(f.cuisine)) continue;
      if (f.minSpice !== undefined && d.spice < f.minSpice) continue; if (f.maxSpice !== undefined && d.spice > f.maxSpice) continue;
      if (f.maxEta !== undefined && d.prep_time + travel > f.maxEta) continue;
      if (!rawDishOk(d, profile, f.extraAllergens, !!f.veg)) continue;
      const sub = d.price * (f.qty ?? 1), fee = Math.min(60, 25 + Math.round(km * 4)), total = sub + fee + Math.round(sub * 0.05);
      if (f.maxTotal !== undefined && total > f.maxTotal) continue;
      if (total > 2000) continue; // needs the double-confirm path, scored by its own intents
      return true;
    }
  }
  return false;
}
