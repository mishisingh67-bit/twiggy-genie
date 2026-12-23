import type { AddressInfo } from 'node:net';
import { openDb, q } from '../src/db.js';
import { seedDatabase } from '../src/seed.js';
import { createApp } from '../src/api.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function startServer() {
  openDb(':memory:'); seedDatabase();
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((r) => server.close(() => r())) };
}
export async function evalToken(base: string, profile: Record<string, unknown>): Promise<string> {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile) });
  return (await r.json()).token;
}
export async function mcpClient(base: string, token: string) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
export async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r: any = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text; let data = r.structuredContent; if (r.isError) { try { data = JSON.parse(text); } catch { data = { error: { code: 'INVALID_PARAMS', message: text } }; } }
  return { ok: !r.isError, data, raw: r };
}
/** first open restaurant + dish in user's city matching predicate (via SQL, independent of the tools) */
export function findDish(city: string, where: string, ...p: any[]) {
  return q.get<any>(`SELECT d.*, r.name rname FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=? AND (r.is_open_flag IS NULL OR r.is_open_flag=1) AND ${where} ORDER BY d.id LIMIT 1`, city, ...p);
}
