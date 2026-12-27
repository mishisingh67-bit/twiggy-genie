## Test logins

No password is needed to try the app:

- **Web UI:** open the live site, choose the **Demo user** tab, pick a diet, allergens, city and budget, and click start. It creates a throwaway user through `POST /api/eval/token`.
- **Your own account:** use the **Sign up** tab (email, password of 8+ characters, profile), or `POST /api/auth/signup` and `POST /api/auth/login`.
- **MCP clients:** call `POST /api/eval/token` (see "Getting a test token" above) and use the returned `tw_...` value as the bearer token on `/mcp`.

## Feature status

| Feature | Status |
|---|---|
| Auth (signup, login, hashed bearer tokens, per-user data) | Done |
| Commerce API (search, menu, cart, preview, place, track, cancel, order lifecycle) | Done |
| MCP server: 8 tools, typed schemas, confirmation-id gate, `POST /api/eval/token` | Done, verified on the deployed server with MCP Inspector |
| Genie web agent (streaming, tool-call trace, live cart) | Done |
| Guardrails in code (allergens, diet, ask again above ₹2,000, untrusted restaurant text) | Done, 0 violations in every eval run |
| Eval script (own 41 intents, official 40 intents; success, violations, tool calls, latency, cost) | Done |
| Real-model eval | Partial: 9 of 40 official intents (free-tier quota); see "Real-model evaluation sample" |
| Voice input and spoken replies | Done (Chrome and Edge; input needs the browser's speech service) |
| Hinglish | Prompt tells Genie to match the user's language, and "haan", "kar do" and "theek hai" count as yes; not covered by a dedicated eval |
| Group orders, weather-based suggestions | Not built |

## AI usage log

I used AI assistants as follows. The agent itself, at runtime, uses `openai/gpt-oss-20b` (and `gpt-oss-120b` in earlier runs) through Groq.

- **Claude (Anthropic)** as a pair-programming and review assistant: it produced the first version of the TypeScript codebase (services, guardrails, MCP server, Genie, evals, tests), reviewed my repository against the brief, and proposed fixes and the voice patch. I read and ran everything, loaded the official dataset into `seed.ts`, changed the code in `services.ts`, `mcp.ts`, `genie.ts`, `scripted.ts`, the tests and the Dockerfile, set up the Render deployment, and ran the evals.
- **What I verified myself:** all tests and the type check; the offline evals; real-model eval runs against Groq; the deployed server with MCP Inspector (all 8 tools, order lifecycle, cancel protection); and the live web UI.
- **Where the AI was wrong or I had to correct it:**
  - It advised enforcing the profile budget as a hard limit. Running the official intents showed that this broke intents 8, 22 and 36, so the profile budget is a soft default and only a budget stated in chat is enforced.
  - My first real-model eval looked like 82.5% success but used almost no tokens: the model calls had failed, and "do nothing" intents passed vacuously. I changed the eval so model errors and offline-fallback runs fail as `LLM_ERROR`.
  - A review found that I had removed the dataset's `is_open` flag from the open check, which closed evening restaurants all day. The flag is now the authority.
- **Prompts that shaped the work:** the task brief and rubric, the official dataset and `intents.json`, and my pasted eval and error output were the inputs I gave the assistant.
