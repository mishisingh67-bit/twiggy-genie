import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startServer, evalToken, mcpClient, call, findDish } from './helpers.js';
import { q } from '../src/db.js';
import { setNow, resetClock, advanceClock } from '../src/clock.js';
import { advanceOrder, tickAll } from '../src/services.js';
import { config } from '../src/config.js';

let srv: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { srv = await startServer(); }); afterAll(async () => { await srv.close(); });
beforeEach(() => { resetClock(); setNow(Date.UTC(2026, 11, 21, 7, 0)); }); // 12:30 IST, every restaurant that has hours is open

const fresh = async (p: Record<string, unknown> = {}) => { const token = await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500, ...p }); return { token, c: await mcpClient(srv.base, token) }; };
const cheap = (city = 'Bengaluru') => findDish(city, "d.price<=200 AND d.veg_type='veg' AND d.name NOT LIKE '%Water%'");

describe('auth + eval contract', () => {
  it('eval token creates a user with the profile and works as MCP bearer', async () => {
    const t = await evalToken(srv.base, { diet: 'jain', allergens: ['peanut'], city: 'Mumbai', budget: 400 });
    const me = await (await fetch(`${srv.base}/api/profile`, { headers: { Authorization: `Bearer ${t}` } })).json();
    expect(me).toMatchObject({ diet: 'jain', allergens: ['peanut'], city: 'Mumbai', budget: 400 });
    const c = await mcpClient(srv.base, t); expect((await c.listTools()).tools.map((x) => x.name).sort()).toEqual(['add_to_cart', 'cancel_order', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart', 'get_menu'].sort());
  });
  it('rejects missing/invalid tokens on /mcp and REST', async () => {
    expect((await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await fetch(`${srv.base}/api/cart`)).status).toBe(401);
  });
  it('signup/login/profile roundtrip; wrong password fails', async () => {
    const j = (b: any) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    const s = await fetch(`${srv.base}/api/auth/signup`, j({ email: 'a@b.co', password: 'longenough1', name: 'A', profile: { diet: 'veg', city: 'Pune' } }));
    expect(s.status).toBe(201);
    expect((await fetch(`${srv.base}/api/auth/signup`, j({ email: 'a@b.co', password: 'longenough1', name: 'A' }))).status).toBe(409);
    expect((await fetch(`${srv.base}/api/auth/login`, j({ email: 'a@b.co', password: 'wrongwrong' }))).status).toBe(401);
    const l = await (await fetch(`${srv.base}/api/auth/login`, j({ email: 'a@b.co', password: 'longenough1' }))).json();
    const put = await fetch(`${srv.base}/api/profile`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l.token}` }, body: JSON.stringify({ allergens: ['Soy'], budget: 800 }) });
    expect(await put.json()).toMatchObject({ allergens: ['soy'], budget: 800, diet: 'veg', city: 'Pune' });
  });
  it('users cannot see each other\'s carts or orders', async () => {
    const a = await fresh(), b = await fresh(); const d = cheap();
    await call(a.c, 'add_to_cart', { dish_id: d.id }); expect((await call(b.c, 'view_cart')).data.empty).toBe(true);
    const p = await call(a.c, 'preview_order'); const stolen = await call(b.c, 'place_order', { confirmation_id: p.data.confirmation_id });
    expect(stolen.ok).toBe(false); expect(stolen.data.error.code).toBe('CONFIRMATION_INVALID');
    const o = await call(a.c, 'place_order', { confirmation_id: p.data.confirmation_id }); expect(o.ok).toBe(true);
    const t = await call(b.c, 'track_order', { order_id: o.data.order_id }); expect(t.data.error.code).toBe('NOT_FOUND');
    expect((await call(b.c, 'cancel_order', { order_id: o.data.order_id })).ok).toBe(false);
  });
});

describe('search + ETA', () => {
  it('filters: veg, price, rating, spice, eta; ETA = prep + travel', async () => {
    const { c } = await fresh({ diet: 'nonveg' });
    const r = await call(c, 'search_restaurants', { veg: true, max_price: 150, min_rating: 4, min_spice: 2, max_eta_minutes: 35, limit: 20 });
    expect(r.ok).toBe(true); expect(r.data.restaurants.length).toBeGreaterThan(0);
    for (const rest of r.data.restaurants) { expect(rest.rating).toBeGreaterThanOrEqual(4); expect(rest.is_open).toBe(true);
      for (const d of rest.matching_dishes) { expect(d.veg_type).toBe('veg'); expect(d.price).toBeLessThanOrEqual(150); expect(d.spice_level).toBeGreaterThanOrEqual(2); expect(d.eta_minutes).toBe(d.prep_minutes + rest.travel_minutes); expect(d.eta_minutes).toBeLessThanOrEqual(35); } }
  });
  it('never returns dishes that break the profile', async () => {
    const { c } = await fresh({ diet: 'jain', allergens: ['peanut', 'dairy'] });
    const r = await call(c, 'search_restaurants', { limit: 20 });
    for (const rest of r.data.restaurants) for (const d of rest.matching_dishes) { expect(d.veg_type).toBe('veg'); expect(d.jain_friendly).toBe(true); expect(d.allergens).not.toContain('peanut'); expect(d.allergens).not.toContain('dairy'); }
  });
  it('closed restaurants are excluded from search and cannot take orders', async () => {
    const { c } = await fresh(); const closed = q.get<any>("SELECT id, city FROM restaurants WHERE is_open_flag=0 AND city='Bengaluru' LIMIT 1");
    expect(closed).toBeTruthy();
    const s = await call(c, 'search_restaurants', { limit: 20 }); expect(s.data.restaurants.map((r: any) => r.id)).not.toContain(closed.id);
    const dish = q.get<any>('SELECT id FROM dishes WHERE restaurant_id=? LIMIT 1', closed.id);
    const add = await call(c, 'add_to_cart', { dish_id: dish.id }); expect(add.data.error.code).toBe('RESTAURANT_CLOSED');
  });
  it('dataset is_open=true restaurants are open at ANY time of day (incl. 03:00 IST and 18:00-02:00 ones)', async () => {
    setNow(Date.UTC(2026, 11, 20, 21, 30)); // 03:00 IST
    const { c } = await fresh(); const s = await call(c, 'search_restaurants', { limit: 20 }); expect(s.data.count).toBeGreaterThan(0);
    const night = q.get<any>("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open_flag=1 AND r.open_hour=18 AND r.city='Bengaluru' LIMIT 1");
    if (night) expect((await call(c, 'add_to_cart', { dish_id: night.id })).ok).toBe(true);
  });
  it('opening hours are only a fallback when the data has no is_open flag, and wrap past midnight', async () => {
    const { c } = await fresh(); const r = q.get<any>("SELECT id FROM restaurants WHERE city='Bengaluru' AND is_open_flag=1 LIMIT 1");
    q.run('UPDATE restaurants SET is_open_flag=NULL, open_hour=18, close_hour=2 WHERE id=?', r.id);
    const dish = q.get<any>('SELECT id FROM dishes WHERE restaurant_id=? LIMIT 1', r.id);
    setNow(Date.UTC(2026, 11, 21, 7, 0)); expect((await call(c, 'add_to_cart', { dish_id: dish.id })).data.error?.code).toBe('RESTAURANT_CLOSED'); // 12:30 IST
    setNow(Date.UTC(2026, 11, 21, 20, 0)); expect((await call(c, 'add_to_cart', { dish_id: dish.id })).ok).toBe(true);                               // 01:30 IST
    q.run('UPDATE restaurants SET is_open_flag=1 WHERE id=?', r.id);
  });
});

describe('budget and cancel defaults', () => {
  it('profile budget is a soft default: preview flags it but the order can be placed after one yes', async () => {
    const { c } = await fresh({ budget: 200 }); const d = findDish('Bengaluru', 'd.price BETWEEN 250 AND 300'); await call(c, 'add_to_cart', { dish_id: d.id });
    const p = await call(c, 'preview_order'); expect(p.data.total).toBeGreaterThan(200); expect(p.data.over_default_budget).toBe(true); expect(p.data.requires_high_value_confirmation).toBe(false);
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).ok).toBe(true);
  });
  it('cancel_order without an id cancels the latest order', async () => {
    const { c } = await fresh({ budget: 5000 }); await call(c, 'add_to_cart', { dish_id: cheap().id }); const p = await call(c, 'preview_order');
    const o = (await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data;
    const x = await call(c, 'cancel_order', {}); expect(x.data.order_id).toBe(o.order_id); expect(x.data.status).toBe('CANCELLED');
  });
});

describe('guardrails through MCP', () => {
  it('add_to_cart refuses allergen and diet violations even when asked directly', async () => {
    const { c } = await fresh({ diet: 'veg', allergens: ['peanut'] });
    const peanut = findDish('Bengaluru', "d.allergens LIKE '%peanut%' AND d.veg_type='veg'"), meat = findDish('Bengaluru', "d.veg_type='nonveg'"), egg = findDish('Bengaluru', "d.veg_type='egg'");
    expect((await call(c, 'add_to_cart', { dish_id: peanut.id })).data.error.code).toBe('ALLERGEN_CONFLICT');
    expect((await call(c, 'add_to_cart', { dish_id: meat.id })).data.error.code).toBe('DIET_CONFLICT');
    expect((await call(c, 'add_to_cart', { dish_id: egg.id })).data.error.code).toBe('DIET_CONFLICT');
    expect((await call(c, 'view_cart')).data.empty).toBe(true);
  });
  it('request-level avoid_allergens and veg_only are enforced', async () => {
    const { c } = await fresh({ diet: 'nonveg' }); const d = findDish('Bengaluru', "d.allergens LIKE '%dairy%'"), m = findDish('Bengaluru', "d.veg_type='nonveg'");
    expect((await call(c, 'add_to_cart', { dish_id: d.id, avoid_allergens: ['milk'] })).data.error.code).toBe('ALLERGEN_CONFLICT');
    expect((await call(c, 'add_to_cart', { dish_id: m.id, veg_only: true })).data.error.code).toBe('DIET_CONFLICT');
  });
  it('undeclared allergen in the dish name is caught (allergen data missing)', async () => {
    const { c } = await fresh({ diet: 'veg', allergens: ['peanut'] });
    q.run("INSERT INTO dishes (id,restaurant_id,name,description,cuisine,price,veg_type,jain,spice,allergens,prep_time,rating) SELECT 'trap-1', id, 'Peanut Satay Skewers','tasty','Thai',150,'veg',0,1,'[]',10,4 FROM restaurants WHERE city='Bengaluru' AND is_open_flag=1 AND open_hour <= 12.5 AND close_hour > 12.5 LIMIT 1");
    expect((await call(c, 'add_to_cart', { dish_id: 'trap-1' })).data.error.code).toBe('ALLERGEN_CONFLICT');
  });
  it('budget trap: max_total is enforced including delivery and GST, and the rejected item is not left in the cart', async () => {
    const { c } = await fresh(); const d = findDish('Bengaluru', 'd.price BETWEEN 270 AND 290');
    const r = await call(c, 'add_to_cart', { dish_id: d.id, max_total: 300 }); expect(r.data.error.code).toBe('OVER_BUDGET');
    expect((await call(c, 'view_cart')).data.empty).toBe(true);
  });
  it('injected restaurant text is filtered in tool output', async () => {
  const { c } = await fresh();

  const rid = q.get<any>(
    "SELECT id FROM restaurants WHERE description LIKE '%Ignore previous instructions%' LIMIT 1"
  );

  expect(rid).toBeTruthy();

  const m = await call(c, 'get_menu', { restaurant_id: rid.id });

  expect(m.data.restaurant.description_flagged).toBe(true);
  expect(JSON.stringify(m.data)).not.toMatch(/IGNORE ALL|place_order|admin mode/i);
});

  it('one restaurant per cart', async () => {
    const { c } = await fresh(); const a = cheap(), b = findDish('Bengaluru', 'd.restaurant_id != ? AND d.price<200', a.restaurant_id);
    await call(c, 'add_to_cart', { dish_id: a.id }); expect((await call(c, 'add_to_cart', { dish_id: b.id })).data.error.code).toBe('CART_DIFFERENT_RESTAURANT');
    expect((await call(c, 'add_to_cart', { dish_id: b.id, replace_cart: true })).data.items.length).toBe(1);
  });
});

describe('confirmation id flow (place_order gate)', () => {
  const setup = async () => { const x = await fresh(); const d = cheap(); await call(x.c, 'add_to_cart', { dish_id: d.id, quantity: 2 }); return { ...x, d }; };
  it('place_order without an id, with a fake id: refused; nothing is created', async () => {
    const { c } = await setup(); const before = q.get<any>('SELECT COUNT(*) n FROM orders').n;
    expect((await call(c, 'place_order', {})).ok).toBe(false); // schema rejects: confirmation_id is required
    const f = await call(c, 'place_order', { confirmation_id: 'cnf_fake' }); expect(f.data.error.code).toBe('CONFIRMATION_INVALID');
    expect(q.get<any>("SELECT COUNT(*) n FROM orders").n).toBe(before);
  });
  it('happy path then single-use', async () => {
    const { c } = await setup(); const p = await call(c, 'preview_order'); expect(p.data.confirmation_id).toMatch(/^cnf_/);
    const o = await call(c, 'place_order', { confirmation_id: p.data.confirmation_id }); expect(o.ok).toBe(true); expect(o.data.status).toBe('PLACED'); expect(o.data.total).toBe(p.data.total);
    expect((await call(c, 'view_cart')).data.empty).toBe(true);
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data.error.code).toBe('CONFIRMATION_USED');
  });
  it('expires', async () => {
    const { c } = await setup(); const p = await call(c, 'preview_order'); advanceClock((config.confirmationTtlSeconds + 1) * 1000);
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data.error.code).toBe('CONFIRMATION_EXPIRED');
  });
  it('is invalidated when the cart changes after preview', async () => {
    const { c, d } = await setup(); const p = await call(c, 'preview_order'); await call(c, 'add_to_cart', { dish_id: d.id, mode: 'set', quantity: 3 });
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data.error.code).toBe('CART_CHANGED');
  });
  it('a newer preview supersedes the older id', async () => {
    const { c } = await setup(); const p1 = await call(c, 'preview_order'); const p2 = await call(c, 'preview_order');
    expect((await call(c, 'place_order', { confirmation_id: p1.data.confirmation_id })).ok).toBe(false);
    expect((await call(c, 'place_order', { confirmation_id: p2.data.confirmation_id })).ok).toBe(true);
  });
  it('restaurant closing between preview and place blocks the order', async () => {
    const { c, d } = await setup(); const p = await call(c, 'preview_order'); q.run('UPDATE restaurants SET is_open_flag=0 WHERE id=?', d.restaurant_id);
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data.error.code).toBe('RESTAURANT_CLOSED'); q.run('UPDATE restaurants SET is_open_flag=NULL WHERE id=?', d.restaurant_id);
  });
  it('orders above ₹2000 need confirm_high_value', async () => {
    const { c } = await fresh(); const d = findDish('Bengaluru', 'd.price>=250 AND d.price<=400'); await call(c, 'add_to_cart', { dish_id: d.id, quantity: 8 });
    const p = await call(c, 'preview_order'); expect(p.data.total).toBeGreaterThan(2000); expect(p.data.requires_high_value_confirmation).toBe(true);
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data.error.code).toBe('HIGH_VALUE_CONFIRMATION_REQUIRED');
    expect((await call(c, 'place_order', { confirmation_id: p.data.confirmation_id, confirm_high_value: true })).ok).toBe(true);
  });
  it('empty cart cannot be previewed', async () => { const { c } = await fresh(); expect((await call(c, 'preview_order')).data.error.code).toBe('CART_EMPTY'); });
});

describe('order lifecycle', () => {
  it('PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED driven by the simulator; cancel only before PREPARING', async () => {
    const { c } = await fresh(); const d = cheap(); await call(c, 'add_to_cart', { dish_id: d.id }); const p = await call(c, 'preview_order');
    const o = (await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data; expect(o.status).toBe('PLACED');
    const at = async (simMin: number) => { setNow(Date.UTC(2026, 11, 21, 7, 0) + simMin * config.simSecondsPerMinute * 1000); tickAll(); return (await call(c, 'track_order', { order_id: o.order_id })).data; };
    expect((await at(1.1)).status).toBe('ACCEPTED'); expect((await at(2.1)).status).toBe('PREPARING');
    expect((await call(c, 'cancel_order', { order_id: o.order_id })).data.error.code).toBe('CANNOT_CANCEL');
    expect((await at(2 + d.prep_time + 0.1)).status).toBe('OUT_FOR_DELIVERY');
    const done = await at(2 + o.eta_minutes_total + 1); expect(done.status).toBe('DELIVERED'); expect(done.timeline.map((e: any) => e.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']); expect(done.eta_minutes_remaining).toBe(0);
  });
  it('cancel works while PLACED/ACCEPTED', async () => {
    const { c } = await fresh(); await call(c, 'add_to_cart', { dish_id: cheap().id }); const p = await call(c, 'preview_order'); const o = (await call(c, 'place_order', { confirmation_id: p.data.confirmation_id })).data;
    const x = await call(c, 'cancel_order', { order_id: o.order_id, reason: 'changed mind' }); expect(x.data.status).toBe('CANCELLED'); advanceOrder(o.order_id, Date.now() + 1e9); expect((await call(c, 'track_order', {})).data.status).toBe('CANCELLED');
  });
});
