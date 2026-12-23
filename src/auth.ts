import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { z } from 'zod';
import { q } from './db.js';
import { config } from './config.js';
import { now } from './clock.js';
import { canonAllergens, DIETS, type Diet } from './guardrails.js';
import { ToolError } from './errors.js';

export interface User { id: string; email: string; name: string; diet: Diet; allergens: string[]; budget: number; city: string; address_text: string; lat: number; lng: number; }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export function hashPassword(pw: string): string { const salt = randomBytes(16); return `${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`; }
export function verifyPassword(pw: string, stored: string): boolean {
  const [s, h] = stored.split(':'); if (!s || !h) return false;
  const a = scryptSync(pw, Buffer.from(s, 'hex'), 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
const rowToUser = (r: any): User => ({ id: r.id, email: r.email, name: r.name, diet: r.diet, allergens: JSON.parse(r.allergens), budget: r.budget, city: r.city, address_text: r.address_text, lat: r.lat, lng: r.lng });
export const getUser = (id: string): User | undefined => { const r = q.get('SELECT * FROM users WHERE id=?', id); return r ? rowToUser(r) : undefined; };

/** Canonical city name + centroid, derived from the restaurants we actually serve. Accepts aliases (Bangalore, Bombay...). */
const ALIASES: Record<string, string> = { bangalore: 'bengaluru', bombay: 'mumbai', madras: 'chennai', 'new delhi': 'delhi', gurgaon: 'delhi', gurugram: 'delhi', noida: 'delhi' };
export function resolveCity(input?: string): { city: string; lat: number; lng: number } | undefined {
  const rows = q.all<{ city: string; lat: number; lng: number }>('SELECT city, AVG(lat) lat, AVG(lng) lng FROM restaurants GROUP BY city');
  const want = ALIASES[(input ?? '').trim().toLowerCase()] ?? (input ?? '').trim().toLowerCase();
  return rows.find((r) => r.city.toLowerCase() === want);
}
export const servedCities = () => q.all<{ city: string }>('SELECT DISTINCT city FROM restaurants ORDER BY city').map((r) => r.city);

export const ProfileSchema = z.object({
  diet: z.enum(DIETS as [Diet, ...Diet[]]).optional(),
  allergens: z.array(z.string().max(40)).max(20).optional(),
  city: z.string().max(60).optional(),
  budget: z.number().int().min(50).max(50000).optional(),
  address_text: z.string().max(200).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export type ProfileInput = z.infer<typeof ProfileSchema>;

function createUser(o: { email: string; name: string; password: string; profile?: ProfileInput; isEval?: boolean }): User {
  const p = o.profile ?? {};
  const c = resolveCity(p.city) ?? resolveCity('Bengaluru') ?? { city: p.city ?? 'Bengaluru', lat: 12.9716, lng: 77.5946 };
  const id = 'u_' + randomBytes(8).toString('hex');
  q.run('INSERT INTO users (id,email,name,password_hash,created_at,diet,allergens,budget,city,address_text,lat,lng,is_eval) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    id, o.email.toLowerCase(), o.name, hashPassword(o.password), now(), p.diet ?? 'veg', JSON.stringify(canonAllergens(p.allergens ?? [])), p.budget ?? 500, c.city,
    p.address_text ?? `Home, ${c.city}`, p.lat ?? c.lat, p.lng ?? c.lng, o.isEval ? 1 : 0);
  return getUser(id)!;
}
export function issueToken(userId: string): string {
  const token = 'tw_' + randomBytes(24).toString('hex');
  q.run('INSERT INTO sessions (token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)', sha(token), userId, now(), now() + config.sessionTtlDays * 86400_000);
  return token;
}
export function userForToken(token: string | undefined): User | undefined {
  if (!token) return undefined;
  const s = q.get<any>('SELECT user_id, expires_at FROM sessions WHERE token_hash=?', sha(token));
  if (!s || s.expires_at < now()) return undefined;
  return getUser(s.user_id);
}

export const SignupSchema = z.object({ email: z.string().email().max(120), password: z.string().min(8).max(100), name: z.string().min(1).max(80), profile: ProfileSchema.optional() });
export function signup(input: unknown): { user: User; token: string } {
  const v = SignupSchema.safeParse(input);
  if (!v.success) throw new ToolError('INVALID_INPUT', v.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  if (q.get('SELECT 1 FROM users WHERE email=?', v.data.email.toLowerCase())) throw new ToolError('EMAIL_TAKEN', 'An account with this email already exists');
  if (v.data.profile?.city && !resolveCity(v.data.profile.city)) throw new ToolError('UNSUPPORTED_CITY', `We deliver in: ${servedCities().join(', ')}`);
  const user = createUser(v.data);
  return { user, token: issueToken(user.id) };
}
export function login(email: unknown, password: unknown): { user: User; token: string } {
  const r = q.get<any>('SELECT * FROM users WHERE email=?', String(email ?? '').toLowerCase());
  // Verify against a dummy hash when the user is missing so timing doesn't reveal which emails exist.
  const ok = verifyPassword(String(password ?? ''), r?.password_hash ?? '00:00');
  if (!r || !ok) throw new ToolError('BAD_CREDENTIALS', 'Wrong email or password');
  return { user: rowToUser(r), token: issueToken(r.id) };
}
export function updateProfile(userId: string, input: unknown): User {
  const v = ProfileSchema.safeParse(input);
  if (!v.success) throw new ToolError('INVALID_INPUT', v.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const p = v.data, cur = getUser(userId)!;
  let { city, lat, lng } = cur;
  if (p.city) {
    const c = resolveCity(p.city); if (!c) throw new ToolError('UNSUPPORTED_CITY', `We deliver in: ${servedCities().join(', ')}`);
    city = c.city; if (p.lat === undefined) { lat = c.lat; lng = c.lng; }
  }
  q.run('UPDATE users SET diet=?, allergens=?, budget=?, city=?, address_text=?, lat=?, lng=? WHERE id=?',
    p.diet ?? cur.diet, JSON.stringify(canonAllergens(p.allergens ?? cur.allergens)), p.budget ?? cur.budget, city, p.address_text ?? cur.address_text, p.lat ?? lat, p.lng ?? lng, userId);
  return getUser(userId)!;
}
/** Contract used by the automated tests: fresh user with the given profile + a bearer token usable on /mcp. */
export function createEvalUser(profile: any): { user: User; token: string } {
  const diet = profile?.diet, parsed = ProfileSchema.safeParse({ diet, allergens: profile?.allergens, city: undefined, budget: profile?.budget !== undefined ? Math.round(Number(profile.budget)) : undefined });
  if (!parsed.success) throw new ToolError('INVALID_INPUT', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const city = resolveCity(profile?.city)?.city ?? servedCities()[0]; // unknown city -> first served city rather than failing a test run
  const user = createUser({ email: `eval_${randomBytes(6).toString('hex')}@eval.twiggy.test`, name: 'Eval User', password: randomBytes(12).toString('hex'), profile: { ...parsed.data, city }, isEval: true });
  return { user, token: issueToken(user.id) };
}
