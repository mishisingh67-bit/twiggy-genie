import type { Request, Response } from 'express';
import { config } from '../config.js';
import { OpenAICompatLLM, type LLM } from './llm.js';
import { ScriptedLLM } from './scripted.js';
import { runTurn, newSession, type Session } from './genie.js';
import { usualOrders } from '../services.js';

const sessions = new Map<string, Session>();
export const resetChat = (userId: string) => sessions.delete(userId);
export const genieHistory = (userId: string) => (sessions.get(userId)?.messages ?? []).filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content).map((m) => ({ role: m.role, content: m.content }));
export const pickLLM = (): LLM => (config.llm.apiKey ? new OpenAICompatLLM() : new ScriptedLLM());

export async function handleChat(req: Request, res: Response) {
  const message = String(req.body?.message ?? '').trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'message is required' } });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const user = req.user!;
  const session = sessions.get(user.id) ?? sessions.set(user.id, newSession()).get(user.id)!;
  const llm = pickLLM();
  if (llm.name.startsWith('scripted')) send({ type: 'notice', message: 'No LLM_API_KEY configured: using the offline scripted planner (limited language understanding).' });
  try {
    const mcpUrl = config.mcpInternalUrl || `http://127.0.0.1:${req.socket.localPort}/mcp`;
    await runTurn({ user, token: req.token!, session, message, llm, emit: send, mcpUrl, usual: usualOrders(user) });
  } catch (e: any) {
    console.error('[chat]', e);
    send({ type: 'error', message: String(e?.message ?? e).slice(0, 300) });
  }
  res.end();
}
