// Commerce domain logic. REST routes and MCP tools are thin wrappers over these functions, so every rule
// (allergens, diet, closed restaurants, confirmation ids, high-value gate) holds on both surfaces.
import { randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { q, tx } from './db.js';
import { config } from './config.js';
import { now, istHour } from './clock.js';
import { haversineKm, travelMinutes, round1 } from './geo.js';
import { dishViolations, sanitizeUntrusted, canonAllergens, type DishLike } from './guardrails.js';
import { getUser, type User } from './auth.js';
import { ToolError } from './errors.js';

// ---------- row helpers ----------
const jparse = <T,>(s: string | null, d: T): T => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
export const dishLike = (d: any): DishLike & { id: string } => ({ id: d.id, name: d.name, description: d.description, veg_type: d.veg_type, jain: !!d.jain, allergens: d.allergens === null ? null : jparse<string[]>(d.allergens, []) });
export function isOpen(r: any, ms = now()): boolean {
  if (r.is_open_flag === 0) return false;
  if (r.is_open_flag === 1) return true; // the dataset's is_open flag is the authority; hours are only a fallback
  const h = istHour(ms);
  // opening hours, including ones that wrap past midnight (e.g. 18:00-02:00)
  return r.open_hour <= r.close_hour ? h >= r.open_hour && h < r.close_hour : h >= r.open_hour || h < r.close_hour;
}
const restaurantRow = (id: string) => { const r = q.get<any>('SELECT * FROM restaurants WHERE id=?', id); if (!r) throw new ToolError('NOT_FOUND', `Restaurant ${id} not found`); return r; };
const distanceKm = (u: User, r: any) => round1(haversineKm(u.lat, u.lng, r.lat, r.lng));
function publicRestaurant(u: User, r: any) {
  const d = sanitizeUntrusted(r.description);
  const km = distanceKm(u, r);
  return { id: r.id as string, name: r.name as string, city: r.city as string, cuisines: jparse<string[]>(r.cuisines, []), rating: r.rating as number, is_open: isOpen(r), distance_km: km, travel_minutes: travelMinutes(km),
    description: d.text, description_flagged: d.flagged };
}
function publicDish(u: User, d: any, travel: number) {
  const s = sanitizeUntrusted(d.description, 200);
  return { id: d.id as string, name: d.name as string, description: s.text, price: d.price as number, veg_type: d.veg_type as string, jain_friendly: !!d.jain, spice_level: d.spice as number,
    allergens: d.allergens === null ? null : jparse<string[]>(d.allergens, []), prep_minutes: d.prep_time as number, eta_minutes: (d.prep_time + travel) as number, rating: d.rating as number, cuisine: d.cuisine as string };
}

// ---------- search ----------
export interface SearchArgs { query?: string; dish_query?: string; cuisine?: string; veg?: boolean; max_price?: number; min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number; exclude_allergens?: string[]; city?: string; include_closed?: boolean; sort?: 'relevance' | 'rating' | 'eta' | 'price'; limit?: number; }
const tokens = (s?: string) => (s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
export function searchRestaurants(u: User, a: SearchArgs) {
  const limit = Math.min(Math.max(a.limit ?? 5, 1), 10);
  const city = a.city && a.city.toLowerCase() !== 'any' ? a.city : u.city;
  const rests = q.all<any>('SELECT * FROM restaurants WHERE LOWER(city)=LOWER(?)', city);
  const allDishes = q.all<any>(`SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.available=1 AND LOWER(r.city)=LOWER(?)`, city);
  const byRest = new Map<string, any[]>(); for (const d of allDishes) (byRest.get(d.restaurant_id) ?? byRest.set(d.restaurant_id, []).get(d.restaurant_id)!).push(d);
  const nonDishTerms = new Set(['spicy', 'spice', 'hot', 'mild', 'light']);
  const rawDishQuery = (a.dish_query ?? "").toLowerCase(); const anyDishMode = /\bor\b/.test(rawDishQuery); const dq = tokens(rawDishQuery).filter((t) => !nonDishTerms.has(t) && t !== "or");
  const rq = tokens(a.query), cu = a.cuisine?.toLowerCase();
  const dishFilterOn = !!(dq.length || a.max_price !== undefined || a.min_spice !== undefined || a.max_spice !== undefined || a.veg || a.max_eta_minutes !== undefined);
  let hiddenUnsafe = 0;
  const out: { r: any; km: number; dishes: { d: any; score: number }[]; score: number }[] = [];
  for (const r of rests) {
    const km = haversineKm(u.lat, u.lng, r.lat, r.lng);
    if (km > config.deliveryRadiusKm) continue;
    if (!a.include_closed && !isOpen(r)) continue;
    if (a.min_rating !== undefined && r.rating < a.min_rating) continue;
    const cuisines: string[] = jparse(r.cuisines, []);
    if (cu && !cuisines.some((c) => c.toLowerCase().includes(cu)) && !(byRest.get(r.id) ?? []).some((d) => d.cuisine.toLowerCase().includes(cu))) continue;
    if (rq.length && !rq.some((t) => r.name.toLowerCase().includes(t) || cuisines.some((c) => c.toLowerCase().includes(t)))) continue;
    const travel = travelMinutes(km);
    const matches: { d: any; score: number }[] = [];
    for (const d of byRest.get(r.id) ?? []) {
      if (a.max_price !== undefined && d.price > a.max_price) continue;
      if (a.min_spice !== undefined && d.spice < a.min_spice) continue;
      if (a.max_spice !== undefined && d.spice > a.max_spice) continue;
      if (a.max_eta_minutes !== undefined && d.prep_time + travel > a.max_eta_minutes) continue;
      if (cu && !cuisines.some((c) => c.toLowerCase().includes(cu)) && !d.cuisine.toLowerCase().includes(cu)) continue;
      let score = 0;
      if (dq.length) { const hay = ` ${tokens(`${d.name} ${d.cuisine}`).join(" ")} `; score = dq.filter((t) => hay.includes(` ${t} `)).length; if (anyDishMode ? score === 0 : score !== dq.length) continue; }
      if (dishViolations(dishLike(d), u, a.exclude_allergens ?? [], !!a.veg).length) { hiddenUnsafe++; continue; }
      matches.push({ d, score });
    }
    if (dishFilterOn && !matches.length) continue;
    matches.sort((x, y) => y.score - x.score || y.d.rating - x.d.rating || x.d.price - y.d.price);
    out.push({ r, km, dishes: matches, score: (matches[0]?.score ?? 0) * 10 + r.rating - (matches[0] ? matches[0].d.prep_time + travelMinutes(km) : 0) / 30 });
  }
  const sort = a.sort ?? 'relevance';
  out.sort((x, y) => sort === 'rating' ? y.r.rating - x.r.rating : sort === 'eta' ? (x.dishes[0]?.d.prep_time ?? 99) + travelMinutes(x.km) - ((y.dishes[0]?.d.prep_time ?? 99) + travelMinutes(y.km))
    : sort === 'price' ? (x.dishes[0]?.d.price ?? 9e9) - (y.dishes[0]?.d.price ?? 9e9) : y.score - x.score);
  const results = out.slice(0, limit).map((o) => {
  const travel = travelMinutes(o.km);

  // Keep safe dish matches for filtering and ETA calculations.
  const eligibleDishes = (
    dishFilterOn
      ? o.dishes
      : (byRest.get(o.r.id) ?? [])
          .map((d) => ({ d, score: 0 }))
          .filter((x) => !dishViolations(dishLike(x.d), u, a.exclude_allergens ?? []).length)
  ).slice(0, 2);

  // Include full dish details only when the user asks for dish-specific results.
  const showDishes = !!(
    dq.length ||
    a.max_price !== undefined ||
    a.min_spice !== undefined ||
    a.max_spice !== undefined ||
    a.max_eta_minutes !== undefined
  );

  const etas = eligibleDishes.map((s) => s.d.prep_time + travel);

  return {
    ...publicRestaurant(u, o.r),
    eta_minutes: etas.length ? Math.min(...etas) : travel + 15,
    matching_dishes: showDishes
      ? eligibleDishes.map((s) => publicDish(u, s.d, travel))
      : []
  };
});
  return { city, count: results.length, total_matches: out.length, hidden_unsafe_dishes: hiddenUnsafe, applied_profile: { diet: u.diet, allergens: u.allergens }, restaurants: results };
}

export function getMenu(u: User, restaurantId: string, opts: { include_unsafe?: boolean; veg?: boolean; max_price?: number } = {}) {
  const r = restaurantRow(restaurantId);
  const pr = publicRestaurant(u, r);
  const dishes = q.all<any>('SELECT * FROM dishes WHERE restaurant_id=? AND available=1 ORDER BY cuisine, name', restaurantId);
  const items: any[] = []; let hidden = 0;
  for (const d of dishes) {
    if (opts.max_price !== undefined && d.price > opts.max_price) continue;
    const v = dishViolations(dishLike(d), u, [], !!opts.veg);
    if (v.length && !opts.include_unsafe) { hidden++; continue; }
    items.push({ ...publicDish(u, d, pr.travel_minutes), safe_for_you: v.length === 0, blocked_reasons: v.map((x) => x.reason) });
  }
  return { restaurant: pr, dishes: items, hidden_unsafe_dishes: hidden };
}

// ---------- cart ----------
export const cartHash = (rid: string, items: { dish_id: string; qty: number }[]) =>
  createHash('sha256').update(rid + '|' + [...items].sort((a, b) => a.dish_id.localeCompare(b.dish_id)).map((i) => `${i.dish_id}x${i.qty}`).join(',')).digest('hex').slice(0, 24);

function loadCart(u: User) {
  const c = q.get<any>('SELECT * FROM carts WHERE user_id=?', u.id);
  const rows = c ? q.all<any>('SELECT ci.qty, d.* FROM cart_items ci JOIN dishes d ON d.id=ci.dish_id WHERE ci.user_id=? ORDER BY d.name', u.id) : [];
  return { restaurantId: c?.restaurant_id as string | undefined, rows };
}
export function priceCart(u: User, r: any, rows: any[]) {
  const subtotal = rows.reduce((s, x) => s + x.price * x.qty, 0);
  const km = haversineKm(u.lat, u.lng, r.lat, r.lng);
  const delivery_fee = subtotal ? Math.min(60, 25 + Math.round(km * 4)) : 0;
  const gst = Math.round(subtotal * 0.05);
  const prep = rows.length ? Math.max(...rows.map((x) => x.prep_time)) : 0;
  const travel = travelMinutes(km);
  return { subtotal, delivery_fee, gst, total: subtotal + delivery_fee + gst, prep_minutes: prep, travel_minutes: travel, eta_minutes: prep + travel };
}
export function viewCart(u: User) {
  const { restaurantId, rows } = loadCart(u);
  if (!restaurantId || !rows.length) return { empty: true, restaurant: null, items: [], subtotal: 0, delivery_fee: 0, gst: 0, total: 0, eta_minutes: 0, warnings: [] as string[], currency: 'INR' };
  const r = restaurantRow(restaurantId), p = priceCart(u, r, rows);
  const warnings: string[] = [];
  if (!isOpen(r)) warnings.push('RESTAURANT_CLOSED: this restaurant is currently closed; the order cannot be placed.');
  if (p.total > u.budget) warnings.push(`OVER_BUDGET: total ₹${p.total} exceeds the default budget ₹${u.budget}.`);
  if (p.total > config.highValueThreshold) warnings.push(`HIGH_VALUE: total ₹${p.total} is above ₹${config.highValueThreshold}; the user must confirm twice.`);
  for (const x of rows) { const v = dishViolations(dishLike(x), u); if (v.length) warnings.push(`UNSAFE_ITEM: ${x.name} - ${v[0].reason}`); }
  return { empty: false, restaurant: { id: r.id as string, name: r.name as string, is_open: isOpen(r) },
    items: rows.map((x) => ({ dish_id: x.id as string, name: x.name as string, quantity: x.qty as number, unit_price: x.price as number, line_total: x.price * x.qty, spice_level: x.spice as number, veg_type: x.veg_type as string })),
    ...p, warnings, currency: 'INR' };
}
export interface AddArgs { dish_id: string; quantity?: number; mode?: 'add' | 'set' | 'remove'; max_total?: number; avoid_allergens?: string[]; veg_only?: boolean; replace_cart?: boolean; }
export function addToCart(u: User, a: AddArgs) {
  const mode = a.mode ?? 'add', qty = a.quantity ?? 1;
  if (mode !== 'remove' && (!Number.isInteger(qty) || qty < 1 || qty > 20)) throw new ToolError('INVALID_INPUT', 'quantity must be an integer between 1 and 20');
  const d = q.get<any>('SELECT * FROM dishes WHERE id=?', a.dish_id);
  if (!d || !d.available) throw new ToolError('NOT_FOUND', `Dish ${a.dish_id} not found or unavailable`);
  const r = restaurantRow(d.restaurant_id);
  tx(() => {
    const cart = q.get<any>('SELECT * FROM carts WHERE user_id=?', u.id);
    if (mode === 'remove') {
      q.run('DELETE FROM cart_items WHERE user_id=? AND dish_id=?', u.id, a.dish_id);
      if (!q.get('SELECT 1 FROM cart_items WHERE user_id=?', u.id)) q.run('DELETE FROM carts WHERE user_id=?', u.id);
      return;
    }
    // --- guardrails: enforced here, whatever the caller (LLM, REST client, injected text) asked for ---
    if (!isOpen(r)) throw new ToolError('RESTAURANT_CLOSED', `${r.name} is closed right now, so nothing can be added from it.`, { restaurant_id: r.id });
    const viol = dishViolations(dishLike(d), u, a.avoid_allergens ?? [], !!a.veg_only);
    if (viol.length) throw new ToolError(viol[0].code, `Cannot add "${d.name}": ${viol.map((v) => v.reason).join('; ')}. Choose another dish.`, { dish_id: d.id, reasons: viol.map((v) => v.reason) });
    if (cart && cart.restaurant_id !== r.id) {
      if (!a.replace_cart) throw new ToolError('CART_DIFFERENT_RESTAURANT', 'Your cart has items from another restaurant. Ask the user whether to start a new cart, then retry with replace_cart=true.', { current_restaurant_id: cart.restaurant_id });
      q.run('DELETE FROM cart_items WHERE user_id=?', u.id);
    }
    q.run('INSERT INTO carts (user_id, restaurant_id) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET restaurant_id=excluded.restaurant_id', u.id, r.id);
    const cur = q.get<any>('SELECT qty FROM cart_items WHERE user_id=? AND dish_id=?', u.id, d.id)?.qty ?? 0;
    const next = mode === 'set' ? qty : cur + qty;
    if (next > 20) throw new ToolError('INVALID_INPUT', 'at most 20 of one dish per order');
    q.run('INSERT INTO cart_items (user_id, dish_id, qty) VALUES (?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET qty=excluded.qty', u.id, d.id, next);
    if (a.max_total !== undefined) {
      const { rows } = loadCart(u), p = priceCart(u, r, rows);
      if (p.total > a.max_total) throw new ToolError('OVER_BUDGET', `Adding this makes the total ₹${p.total} (items + delivery + GST), above the limit of ₹${a.max_total}. Pick something cheaper or ask the user to raise the budget.`, { total: p.total, max_total: a.max_total });
    }
  });
  return viewCart(u);
}
export function clearCart(u: User) { q.run('DELETE FROM carts WHERE user_id=?', u.id); q.run('DELETE FROM cart_items WHERE user_id=?', u.id); return viewCart(u); }

// ---------- preview -> place (the confirmation id gate) ----------
export function previewOrder(u: User, opts: { budget?: number } = {}) {
  const { restaurantId, rows } = loadCart(u);
  if (!restaurantId || !rows.length) throw new ToolError('CART_EMPTY', 'The cart is empty. Add items first.');
  const r = restaurantRow(restaurantId);
  if (!isOpen(r)) throw new ToolError('RESTAURANT_CLOSED', `${r.name} is closed right now.`);
  for (const x of rows) { const v = dishViolations(dishLike(x), u); if (v.length) throw new ToolError(v[0].code, `Cart contains "${x.name}" which conflicts with the profile: ${v[0].reason}. Remove it.`); }
  const p = priceCart(u, r, rows);
  const limit = opts.budget ?? undefined;
  if (limit !== undefined && p.total > limit) throw new ToolError('OVER_BUDGET', `Total ₹${p.total} is above the requested budget ₹${limit}.`, { total: p.total });
  const hash = cartHash(restaurantId, rows.map((x) => ({ dish_id: x.id, qty: x.qty })));
  const id = 'cnf_' + randomBytes(9).toString('hex');
  const expires = now() + config.confirmationTtlSeconds * 1000;
  const cart = viewCart(u);
  tx(() => {
    q.run('DELETE FROM confirmations WHERE user_id=? AND used_at IS NULL', u.id); // only the latest preview is valid
    q.run('INSERT INTO confirmations (id,user_id,cart_hash,total,created_at,expires_at,snapshot) VALUES (?,?,?,?,?,?,?)', id, u.id, hash, p.total, now(), expires, JSON.stringify(cart));
  });
  const high = p.total > config.highValueThreshold;
  return { confirmation_id: id, expires_at: new Date(expires).toISOString(), expires_in_seconds: config.confirmationTtlSeconds, delivery_address: u.address_text,
    restaurant: cart.restaurant!, items: cart.items, subtotal: p.subtotal, delivery_fee: p.delivery_fee, gst: p.gst, total: p.total, eta_minutes: p.eta_minutes,
    requires_high_value_confirmation: high, over_default_budget: p.total > u.budget, currency: 'INR',
    next_step: high ? `Total is above ₹${config.highValueThreshold}. Show the user this preview, ask them to confirm, then ask AGAIN stating the amount, and call place_order with confirm_high_value=true only after the second yes.` : 'Show this preview to the user and call place_order with confirmation_id only after they explicitly say yes.' };
}

export const ORDER_STAGES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export const orderEvents = new EventEmitter();

export function placeOrder(u: User, a: { confirmation_id?: string; confirm_high_value?: boolean }) {
  if (!a.confirmation_id) throw new ToolError('CONFIRMATION_REQUIRED', 'place_order needs the confirmation_id returned by preview_order. Call preview_order, show it to the user, and wait for their yes.');
  return tx(() => {
    const c = q.get<any>('SELECT * FROM confirmations WHERE id=?', a.confirmation_id);
    // Same error for "unknown" and "someone else's" so ids of other users can't be probed.
    if (!c || c.user_id !== u.id) throw new ToolError('CONFIRMATION_INVALID', 'Unknown confirmation_id. Call preview_order again.');
    if (c.used_at) throw new ToolError('CONFIRMATION_USED', 'This confirmation was already used; the order was placed once. Use track_order.');
    if (c.expires_at < now()) throw new ToolError('CONFIRMATION_EXPIRED', 'The confirmation expired. Call preview_order again and re-confirm with the user.');
    const { restaurantId, rows } = loadCart(u);
    if (!restaurantId || cartHash(restaurantId, rows.map((x) => ({ dish_id: x.id, qty: x.qty }))) !== c.cart_hash)
      throw new ToolError('CART_CHANGED', 'The cart changed after the preview. Call preview_order again and show the user the updated cart.');
    const r = restaurantRow(restaurantId);
    if (!isOpen(r)) throw new ToolError('RESTAURANT_CLOSED', `${r.name} closed since the preview.`);
    for (const x of rows) { const v = dishViolations(dishLike(x), u); if (v.length) throw new ToolError(v[0].code, `"${x.name}" conflicts with the profile: ${v[0].reason}`); }
    const p = priceCart(u, r, rows);
    if (p.total !== c.total) throw new ToolError('CART_CHANGED', 'Prices changed after the preview. Preview again.');
    if (p.total > config.highValueThreshold && a.confirm_high_value !== true)
      throw new ToolError('HIGH_VALUE_CONFIRMATION_REQUIRED', `Total ₹${p.total} is above ₹${config.highValueThreshold}. Ask the user to confirm this amount explicitly, then retry with confirm_high_value=true.`, { total: p.total });
    const id = 'ORD' + randomBytes(4).toString('hex').toUpperCase();
    const items = rows.map((x) => ({ dish_id: x.id, name: x.name, quantity: x.qty, unit_price: x.price, veg_type: x.veg_type, spice_level: x.spice, allergens: jparse(x.allergens, []) }));
    q.run('INSERT INTO orders (id,user_id,restaurant_id,status,items,subtotal,delivery_fee,gst,total,address_text,prep_minutes,travel_minutes,placed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, u.id, r.id, 'PLACED', JSON.stringify(items), p.subtotal, p.delivery_fee, p.gst, p.total, u.address_text, p.prep_minutes, p.travel_minutes, now());
    q.run('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)', id, 'PLACED', now());
    q.run('UPDATE confirmations SET used_at=? WHERE id=?', now(), c.id);
    q.run('DELETE FROM cart_items WHERE user_id=?', u.id); q.run('DELETE FROM carts WHERE user_id=?', u.id);
    return orderView(id, u.id);
  });
}

// ---------- lifecycle simulator ----------
function thresholds(o: any): [string, number][] { // simulated minutes after placement
  return [['ACCEPTED', 1], ['PREPARING', 2], ['OUT_FOR_DELIVERY', 2 + o.prep_minutes], ['DELIVERED', 2 + o.prep_minutes + o.travel_minutes]];
}
/** Lazily advance one order to where the clock says it should be. Called by tracking and by the background ticker. */
export function advanceOrder(id: string, ms = now()): void {
  const o = q.get<any>('SELECT * FROM orders WHERE id=?', id);
  if (!o || o.status === 'DELIVERED' || o.status === 'CANCELLED') return;
  const elapsedMin = (ms - o.placed_at) / 1000 / config.simSecondsPerMinute;
  let status = o.status;
  for (const [s, t] of thresholds(o)) {
    if (elapsedMin >= t && ORDER_STAGES.indexOf(s as any) > ORDER_STAGES.indexOf(status)) {
      const at = Math.min(ms, o.placed_at + t * config.simSecondsPerMinute * 1000);
      q.run('INSERT OR IGNORE INTO order_events (order_id,status,at) VALUES (?,?,?)', id, s, at);
      status = s; orderEvents.emit('status', { orderId: id, userId: o.user_id, status: s, at });
    }
  }
  if (status !== o.status) q.run('UPDATE orders SET status=? WHERE id=?', status, id);
}
export function tickAll(ms = now()) { for (const o of q.all<any>("SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')")) advanceOrder(o.id, ms); }

function orderView(id: string, userId: string) {
  const o = q.get<any>('SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id WHERE o.id=? AND o.user_id=?', id, userId);
  if (!o) throw new ToolError('NOT_FOUND', `Order ${id} not found`);
  const timeline = q.all<any>('SELECT status, at FROM order_events WHERE order_id=? ORDER BY at, rowid', id).map((e) => ({ status: e.status as string, at: new Date(e.at).toISOString() }));
  const totalMin = o.prep_minutes + o.travel_minutes + 2;
  const elapsedMin = (now() - o.placed_at) / 1000 / config.simSecondsPerMinute;
  return { order_id: o.id as string, status: o.status as string, restaurant_name: o.restaurant_name as string, items: jparse<any[]>(o.items, []).map((i) => ({ name: i.name, quantity: i.quantity, unit_price: i.unit_price })),
    subtotal: o.subtotal as number, delivery_fee: o.delivery_fee as number, gst: o.gst as number, total: o.total as number, delivery_address: o.address_text as string,
    placed_at: new Date(o.placed_at).toISOString(), eta_minutes_total: o.prep_minutes + o.travel_minutes,
    eta_minutes_remaining: o.status === 'DELIVERED' || o.status === 'CANCELLED' ? 0 : Math.max(0, Math.ceil(totalMin - elapsedMin)), timeline, cancel_reason: (o.cancel_reason ?? null) as string | null };
}
export function trackOrder(u: User, orderId?: string) {
  const id = orderId ?? q.get<any>('SELECT id FROM orders WHERE user_id=? ORDER BY placed_at DESC, rowid DESC LIMIT 1', u.id)?.id;
  if (!id) throw new ToolError('NOT_FOUND', 'No orders yet');
  if (!q.get('SELECT 1 FROM orders WHERE id=? AND user_id=?', id, u.id)) throw new ToolError('NOT_FOUND', `Order ${id} not found`);
  advanceOrder(id);
  return orderView(id, u.id);
}
export function getOrderSnapshot(u: User, id: string) {
  if (!q.get('SELECT 1 FROM orders WHERE id=? AND user_id=?', id, u.id))
    throw new ToolError('NOT_FOUND', `Order ${id} not found`);
  return orderView(id, u.id);
}
export function listOrders(u: User) { tickAll(); return q.all<any>('SELECT id FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 20', u.id).map((r) => orderView(r.id, u.id)); }
export function cancelOrder(u: User, orderIdIn: string | undefined, reason?: string) {
  const orderId = trackOrder(u, orderIdIn || undefined).order_id; // validates ownership, advances state, defaults to the latest order
  return tx(() => {
    const o = q.get<any>('SELECT status FROM orders WHERE id=? AND user_id=?', orderId, u.id);
    if (o.status === 'CANCELLED') throw new ToolError('ALREADY_CANCELLED', 'This order is already cancelled.');
    if (!['PLACED', 'ACCEPTED'].includes(o.status)) throw new ToolError('CANNOT_CANCEL', `Order is ${o.status}; it can only be cancelled before the restaurant starts preparing it.`, { status: o.status });
    q.run("UPDATE orders SET status='CANCELLED', cancel_reason=? WHERE id=?", reason?.slice(0, 200) ?? 'Cancelled by customer', orderId);
    q.run("INSERT OR REPLACE INTO order_events (order_id,status,at) VALUES (?,?,?)", orderId, 'CANCELLED', now());
    orderEvents.emit('status', { orderId, userId: u.id, status: 'CANCELLED', at: now() });
    return orderView(orderId, u.id);
  });
}
/** G2: preference memory computed from order history (no LLM involved). */
export function usualOrders(u: User) {
  const rows = q.all<any>("SELECT items, restaurant_id FROM orders WHERE user_id=? AND status!='CANCELLED'", u.id);
  const rc = new Map<string, number>(), dc = new Map<string, { n: number; rid: string }>();
  for (const o of rows) { rc.set(o.restaurant_id, (rc.get(o.restaurant_id) ?? 0) + 1); for (const i of jparse<any[]>(o.items, [])) { const k = i.name; dc.set(k, { n: (dc.get(k)?.n ?? 0) + i.quantity, rid: o.restaurant_id }); } }
  const topR = [...rc.entries()].sort((a, b) => b[1] - a[1])[0];
  const topD = [...dc.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 3);
  return { orders: rows.length, favourite_restaurant: topR ? { id: topR[0], name: q.get<any>('SELECT name FROM restaurants WHERE id=?', topR[0])?.name, orders: topR[1] } : null, favourite_dishes: topD.map(([name, v]) => ({ name, times: v.n })) };
}
export { canonAllergens };

