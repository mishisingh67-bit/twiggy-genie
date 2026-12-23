import { config } from '../config.js';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface ChatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string }
export interface ToolDef { type: 'function'; function: { name: string; description: string; parameters: unknown } }
export interface LLMResult { content: string; tool_calls: ToolCall[]; usage: { in: number; out: number } }
export interface LLM { name: string; chat(messages: ChatMessage[], tools: ToolDef[], onToken?: (t: string) => void): Promise<LLMResult> }

/** Any OpenAI-compatible endpoint with tool calling: Groq, OpenRouter, Gemini (openai-compat), OpenAI, local vLLM... */
export class OpenAICompatLLM implements LLM {
  name: string;
  constructor(private o = config.llm) { this.name = `${new URL(o.baseUrl).host}/${o.model}`; }
  async chat(messages: ChatMessage[], tools: ToolDef[], onToken?: (t: string) => void): Promise<LLMResult> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.o.baseUrl}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.o.apiKey}` },
        body: JSON.stringify({ model: this.o.model, messages, tools, tool_choice: 'auto', temperature: 0.2, stream: true, stream_options: { include_usage: true } }),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
      if (!res.ok || !res.body) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);
      let content = '', usage = { in: 0, out: 0 };
      const calls: Record<number, ToolCall> = {};
      const dec = new TextDecoder(); let buf = '';
      for await (const chunk of res.body as any) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim(); if (data === '[DONE]') continue;
          let j: any; try { j = JSON.parse(data); } catch { continue; }
          if (j.usage) usage = { in: j.usage.prompt_tokens ?? 0, out: j.usage.completion_tokens ?? 0 };
          const d = j.choices?.[0]?.delta; if (!d) continue;
          if (d.content) { content += d.content; onToken?.(d.content); }
          for (const tc of d.tool_calls ?? []) {
            const c = (calls[tc.index ?? 0] ??= { id: tc.id ?? `call_${Math.random().toString(36).slice(2, 10)}`, type: 'function', function: { name: '', arguments: '' } });
            if (tc.id) c.id = tc.id; if (tc.function?.name) c.function.name += tc.function.name; if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
          }
        }
      }
      if (!usage.in) usage = { in: Math.ceil(JSON.stringify(messages).length / 4), out: Math.ceil((content.length + JSON.stringify(calls).length) / 4) };
      return { content, tool_calls: Object.values(calls).filter((c) => c.function.name), usage };
    }
  }
}
export const llmCost = (u: { in: number; out: number }) => (u.in * config.llm.priceInPerM + u.out * config.llm.priceOutPerM) / 1e6;
