import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { ToolError, HTTP_STATUS } from './errors.js';
import { signup, login, userForToken, updateProfile, createEvalUser, type User } from './auth.js';
import * as S from './services.js';
import { buildMcpServer } from './mcp.js';
import { handleChat, resetChat, genieHistory } from './agent/chat.js';

declare global { namespace Express { interface Request { user?: User; token?: string } } }

const hits = new Map<string, number[]>();
const limiter = (name: string, max: number, windowMs = 60_000) => (req: Request, _res: Response, next: NextFunction) => {
  const key = `${name}:${req.ip}`, t = Date.now(), arr = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
  if (arr.length >= max) return next(new ToolError('RATE_LIMITED', 'Too many requests, slow down'));
  arr.push(t); hits.set(key, arr); next();
};
const bearer = (req: Request) => { const h = req.headers.authorization ?? ''; return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined; };
export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  const token = bearer(req), user = userForToken(token);
  if (!user) { res.setHeader('WWW-Authenticate', 'Bearer realm="twiggy"'); return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid bearer token' } }); }
  req.user = user; req.token = token; next();
};
const h = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response, next: NextFunction) => { try { await fn(req, res); } catch (e) { next(e); } };
const pub = (u: User) => ({ id: u.id, email: u.email, name: u.name, diet: u.diet, allergens: u.allergens, budget: u.budget, city: u.city, address_text: u.address_text });

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(cors({ origin: true, exposedHeaders: ['Mcp-Session-Id'] }));
  app.use(express.json({ limit: '256kb' }));
  const r = express.Router();

  r.post('/auth/signup', limiter('auth', 10), h((req, res) => { const { user, token } = signup(req.body); res.status(201).json({ token, user: pub(user) }); }));
  r.post('/auth/login', limiter('auth', 20), h((req, res) => { const { user, token } = login(req.body?.email, req.body?.password); res.json({ token, user: pub(user) }); }));
  // Required by the evaluation harness: fresh user with the given profile, returns a bearer token that also works on /mcp.
  if (config.enableEvalToken) r.post('/eval/token', limiter('eval', 120), h((req, res) => { const { token } = createEvalUser(req.body ?? {}); res.json({ token }); }));
  r.get('/profile', requireAuth, (req, res) => res.json(pub(req.user!)));
  r.put('/profile', requireAuth, h((req, res) => res.json(pub(updateProfile(req.user!.id, req.body)))));

  r.get('/restaurants', requireAuth, h((req, res) => {
    const g = req.query, n = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v)), s = (v: unknown) => (v === undefined || v === '' ? undefined : String(v));
    res.json(S.searchRestaurants(req.user!, { query: s(g.query), dish_query: s(g.dish_query), cuisine: s(g.cuisine), veg: g.veg === undefined ? undefined : g.veg === 'true', max_price: n(g.max_price), min_rating: n(g.min_rating),
      max_eta_minutes: n(g.max_eta), min_spice: n(g.min_spice), max_spice: n(g.max_spice), city: s(g.city), include_closed: g.include_closed === 'true', limit: n(g.limit), sort: s(g.sort) as any }));
  }));
  r.get('/restaurants/:id/menu', requireAuth, h((req, res) => res.json(S.getMenu(req.user!, String(req.params.id), { include_unsafe: req.query.include_unsafe === 'true' }))));
  r.get('/cart', requireAuth, (req, res) => res.json(S.viewCart(req.user!)));
  r.post('/cart/items', requireAuth, h((req, res) => res.json(S.addToCart(req.user!, req.body ?? {}))));
  r.delete('/cart', requireAuth, (req, res) => res.json(S.clearCart(req.user!)));
  r.post('/orders/preview', requireAuth, h((req, res) => res.json(S.previewOrder(req.user!, req.body ?? {}))));
  r.post('/orders', requireAuth, h((req, res) => res.status(201).json(S.placeOrder(req.user!, req.body ?? {}))));
  r.get('/orders', requireAuth, (req, res) => res.json({ orders: S.listOrders(req.user!) }));
  r.get('/orders/:id', requireAuth, h((req, res) => res.json(S.trackOrder(req.user!, String(req.params.id)))));
  r.post('/orders/:id/cancel', requireAuth, h((req, res) => res.json(S.cancelOrder(req.user!, String(req.params.id), req.body?.reason))));
  // G3: live order tracking as Server-Sent Events (fetch-streamed by the web client so the bearer header can be used)
  r.get('/orders/:id/stream', requireAuth, h((req, res) => {
    const u = req.user!, id = String(req.params.id);
    const first = S.trackOrder(u, id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    send(first);
    const onStatus = (e: any) => { if (e.orderId === id) { send(S.getOrderSnapshot(u, id)); if (['DELIVERED', 'CANCELLED'].includes(e.status)) res.end(); } };
    S.orderEvents.on('status', onStatus);
    const hb = setInterval(() => res.write(': hb\n\n'), 15000);
    if (['DELIVERED', 'CANCELLED'].includes(first.status)) { clearInterval(hb); S.orderEvents.off('status', onStatus); return res.end(); }
    req.on('close', () => { clearInterval(hb); S.orderEvents.off('status', onStatus); });
  }));

  // Genie
  r.post('/chat', requireAuth, limiter('chat', 60), (req, res) => handleChat(req, res));
  r.post('/chat/reset', requireAuth, (req, res) => { resetChat(req.user!.id); res.json({ ok: true }); });
  r.get('/chat/history', requireAuth, (req, res) => res.json({ messages: genieHistory(req.user!.id) }));
  r.get('/usual', requireAuth, (req, res) => res.json(S.usualOrders(req.user!)));
  app.use('/api', r);

  // MCP: Streamable HTTP, stateless, one server instance per request bound to the authenticated user.
  app.post('/mcp', requireAuth, async (req, res) => {
    const server = buildMcpServer(req.user!);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch (e) { console.error('[mcp]', e); if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }); }
  });
  const notAllowed = (_q: Request, res: Response) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. Use POST (stateless Streamable HTTP).' }, id: null });
  app.get('/mcp', notAllowed); app.delete('/mcp', notAllowed);

  app.get('/healthz', (_q, res) => res.json({ ok: true }));
  app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web')));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ToolError) return res.status(HTTP_STATUS[err.code] ?? 409).json({ error: err.toJSON() });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Malformed JSON' } });
    console.error('[api]', err); res.status(500).json({ error: { code: 'INTERNAL', message: 'Unexpected server error' } });
  });
  return app;
}
