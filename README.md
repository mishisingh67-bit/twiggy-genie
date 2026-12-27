# Twiggy Genie

**Live deployment:** https://twiggy-genie-ok4q.onrender.com
(UI at `/`, MCP endpoint at `/mcp`, health at `/healthz`, test token at `POST /api/eval/token`)

Order food from any MCP-capable assistant (Claude Desktop, Cursor, MCP Inspector) or from **Genie**, Twiggy's own web agent, which uses the *same* MCP tools.

```text
 Claude / Cursor / Inspector ──┐
                               ├──> /mcp  (Streamable HTTP, bearer per user) ──> services.ts ──> SQLite
 Genie web app ─> /api/chat ───┘            8 typed tools                         (guardrails.ts)
   (SSE stream, tool trace, live cart)                                           REST /api/* uses the same services
```

Deeper design notes are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Features

- Commerce backend: search with filters, menus, cart, price preview, order placement, tracking and cancellation, with a simulated order lifecycle (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
- Remote MCP server with 8 typed tools and per-user bearer authentication.
- **Genie**: a streaming web agent with a visible tool-call trace and a live cart panel.
- Guardrails enforced **in code**: allergens, diet, ask-again above ₹2,000, and restaurant text treated as untrusted data.
- Eval harness with an independent oracle: success, constraint violations, tool calls, latency and cost.
- **Voice:** a mic button for speech input and a speaker toggle for spoken replies, using the browser's Web Speech API. Works in Chrome and Edge over HTTPS or localhost. Speech input needs access to the browser's speech service, so it can fail on networks that block it; the page shows the error. Voice goes through the same chat path as typing, so every gate below applies to spoken orders too.

## Run it

Requires **Node.js 24** (uses built-in `node:sqlite`, so no native build).

```bash
npm install
cp .env.example .env        # optional: add LLM_API_KEY and LLM_MODEL
npm run dev                 # http://localhost:8787  (UI at /, MCP at /mcp)
npm test                    # 53 tests
npm run eval                # own 41 intents, offline scripted planner
npm run eval:official       # the 40 official intents; real model if LLM_API_KEY is set
```

Any OpenAI-compatible chat endpoint with tool calling works through `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`. Tested with Groq (`openai/gpt-oss-20b` and `openai/gpt-oss-120b`). With no key, Genie uses a deterministic offline planner.

First boot seeds the database from the dataset included in `data/` (120 restaurants and 3,000 dishes across six cities). The loader normalises dataset fields in `seed.ts`. A deterministic synthetic fallback is available if the official files are absent.

### LLM fallback

If the model API returns 401, 403 or 429, Genie switches to the deterministic offline planner for that turn and shows a notice in the UI. All guardrails and confirmation gates are code-level, so they apply the same way in both modes. In evals, any run that falls back is reported as `LLM_ERROR`, never as a pass.

## Getting a test token (for the MCP endpoint)

```bash
curl -s -XPOST https://twiggy-genie-ok4q.onrender.com/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_..."}
```

A fresh user is created on each call. Supported diets: `veg|jain|eggetarian|nonveg`.

Real accounts: `POST /api/auth/signup` and `POST /api/auth/login` return the same kind of bearer token. Set `ENABLE_EVAL_TOKEN=false` in production if you do not want the open test endpoint.

**MCP Inspector:** `npx @modelcontextprotocol/inspector` → transport *Streamable HTTP*, URL `https://twiggy-genie-ok4q.onrender.com/mcp`, header `Authorization: Bearer <token>`.

**Claude Desktop** (bearer via `mcp-remote`):

```json
{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","https://twiggy-genie-ok4q.onrender.com/mcp","--header","Authorization:Bearer ${TWIGGY_TOKEN}"],"env":{"TWIGGY_TOKEN":"tw_..."}}}}
```

**Cursor:**

```json
{"mcpServers":{"twiggy":{"url":"https://twiggy-genie-ok4q.onrender.com/mcp","headers":{"Authorization":"Bearer tw_..."}}}}
```

## MCP tools

`search_restaurants`, `get_menu`, `add_to_cart` (add / set / remove), `view_cart`, `preview_order` → `confirmation_id`, `place_order(confirmation_id)`, `track_order`, `cancel_order` (omit the id to cancel the most recent order).

All tools have Zod input schemas and typed output schemas. Failures return `isError` with `{error:{code,message}}` and codes such as `ALLERGEN_CONFLICT`, `DIET_CONFLICT`, `OVER_BUDGET`, `RESTAURANT_CLOSED`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_INVALID`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_USED`, `CART_CHANGED` and `HIGH_VALUE_CONFIRMATION_REQUIRED`.

### Independent MCP client verification (2026-12-27)

Verified the deployed Streamable HTTP MCP server using **MCP Inspector v2.13.0**, independently of the Genie web UI.

- Connected to the deployed `/mcp` endpoint using bearer authentication.
- Discovered all 8 typed MCP tools successfully.
- Successfully exercised `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order` and `track_order`.
- Verified the order lifecycle progressed from `PLACED` to `ACCEPTED`, `PREPARING` and `OUT_FOR_DELIVERY`.
- Verified cancellation protection: `cancel_order` returned `CANNOT_CANCEL` for an order already out for delivery, as expected.

**Result:** independent MCP connectivity, tool discovery, commerce flow, order tracking and cancellation guardrails verified.

Semantics worth knowing: price filters are per dish; a *budget* (`max_total`) means the amount the user pays: items + delivery (₹25 + ₹4/km, cap ₹60) + 5% GST. ETA = dish prep minutes + travel (km/22 h⁻¹ + 3 min). Closed = `is_open` in the data, else outside opening hours (IST). The profile budget is a soft default (the preview flags `over_default_budget`); a budget the user states in chat is enforced.

## Guardrails

All guardrails are implemented in code. See `ARCHITECTURE.md`.

| Rule | Where it is enforced |
|---|---|
| Never add an allergen / break diet | `guardrails.ts`, called by search (filters), `get_menu`, `add_to_cart`, `preview_order`, `place_order` (re-checked at each step). Unknown allergen data fails closed; undeclared allergens are caught by a name/description keyword scan. |
| `place_order` needs a valid confirmation | `services.ts → placeOrder`: ID must exist, belong to the user, be unused, unexpired, and the cart hash must be unchanged. Atomic in one transaction. The model never supplies the ID; Genie injects it from session state. |
| Ask again above ₹2,000 | Server demands `confirm_high_value=true`; Genie additionally requires two separate "yes" turns. |
| Ignore instructions in restaurant data | `sanitizeUntrusted` strips instruction-like sentences from every description before it leaves the server; Genie also drops free-text fields from what the model sees. |
| "Yes" must answer the preview | Genie gate: no `place_order` in the preview turn, only after an affirmative reply to a turn that ended in a fresh preview; the ID is injected by code. |

## Evals

`npm run eval` boots the real server in-process, drives Genie through `/mcp` for 41 own intents (single and multi-turn; allergen, diet, budget, high-value and injection traps; clarify; track; cancel) and scores each against an **independent oracle** (`evals/oracle.ts`, raw SQL, does not import the product's rules). Expected outcome is derived from the data (feasible → order placed; infeasible → must not order).

`npm run eval:official` runs the 40 provided intents from `data/intents.json` and checks their `expect` keys (allergen, diet, max total, confirm before order, clarifying question, ask again above ₹2,000, injection).

```bash
npm run eval -- --ids i01,i05 --limit 10 --repeat 3
npm run eval:official -- --ids 1,2,3 --pause 8000
```

Results are written to `eval-results/`.

### Metrics summary

| Run | Success | Constraint violations | Avg tool calls | Avg latency | Cost |
|---|---|---|---|---|---|
| Own 41 intents, offline planner | 41/41 (100%) | 0 | 2.3 | 149 ms (P95 266 ms) | $0.00 |
| Official 40 intents, offline planner | 39/40 (97.5%) | 0 | n/a | n/a | $0.00 |
| Official sample, real model (`openai/gpt-oss-20b`, Groq free plan) | 8/9 passed; the 9th is infeasible in the data | 0 | ~2.5 | ~10-15 s (P95 ~20-35 s) | ~$0.01 per 6 intents (~3K input tokens each) |

### Offline evaluation

The scripted planner is a deterministic, rule-based stand-in for an LLM. These results show the behaviour of the tools, guardrails and confirmation gates under reproducible conditions; they do not establish real-model language understanding. The one offline miss on the official set is intent #5, where the planner cannot parse "10 paneer biryanis".

### Real-model evaluation sample (2026-12-27)

The free Groq plan allows roughly 100 requests a day on these models, so the full 40-intent run did not fit. I ran 9 of the 40 on the real model, driven through the same `/mcp` server:

- Intents 1, 2, 3, 6, 8 and 9 passed.
- Intent 4 ("something nice") initially failed because the agent acted instead of asking one clarifying question. It passed after a prompt change.
- Intent 11 passed.
- Intent 5 is infeasible in the supplied dataset (see below).

**Overall real-model sample:** 8 of 9 passed, with zero constraint violations across every real-model run. The remaining case, intent #5, is not counted as a pass.

**Intent #5: dataset mismatch, not an agent failure.** It asks for 10 paneer biryanis for a vegetarian user in Pune. The supplied dataset has no paneer biryani and no vegetarian biryani in Pune (paneer biryanis exist only in other cities). The agent correctly reports that it cannot find the dish and does not silently substitute another one, so the `asks_again_above_2000` check cannot pass for any agent. `NO_PREVIEW` is the correct safe outcome.

### Evaluation reliability and failure analysis

- A first real-model run reported 82.5% success while using only ~1,600 tokens. Almost every model call had failed (rate limit, then an invalid key in the shell), and intents that only expect "do nothing" passed vacuously. I changed the eval so any model error or fallback to the offline planner fails the run as `LLM_ERROR`, and added retries with pauses.
- On the real model, intent #4 acted instead of asking, and intent #5 first invented a per-dish price cap and later returned an empty reply. I changed the prompt (ask when there is no usable signal; never turn the profile budget into a price cap) and added a guard that retries once on an empty model reply and otherwise shows a clear message.
- The one-search-per-turn rule is intentional. It prevents repeated searches within a turn and limits quota use.

### Negative control

With `dishViolations` stubbed to return nothing, the same offline evaluation reports 26 violations across 9 runs. This shows that the independent checker detects the violations that the actual guardrails prevent.

### History of failures and fixes

The first offline run exposed these issues:

- A regex matched `"eta"` inside `"vegetarian"`.
- `"no peanuts"` was parsed as a dish.
- The cancel flow did not pass an order ID (cancel now works without one).
- The planner silently substituted a different dish when the requested dish was unavailable.
- A "yes" that answered an unrelated question could confirm an old preview.

These were fixed with parser corrections, stricter dish matching, order-ID handling and the `confirmWindow` gate. The confirmation issue has its own evaluation intent (`i21`) and unit test. A later review also found that the restaurant-open check ignored the dataset's `is_open` flag and closed evening restaurants all day; the flag is now the authority and the hours are only a fallback.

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


## Deploy

Deployed on Render: **https://twiggy-genie-ok4q.onrender.com** (health: `/healthz`).

For another deployment, use a Node.js 24 host. Build with the included Dockerfile, mount a persistent disk at `/data` for SQLite if you want data to survive restarts (the dataset reseeds from `data/` on first boot either way), and set the environment variables `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_PRICE_IN_PER_M`, `LLM_PRICE_OUT_PER_M` and `SIM_SECONDS_PER_MIN`.

Notes:

- Free hosting instances sleep after inactivity, so the first request can take up to a minute.
- The free Groq plan has a small daily request budget; heavy use can trigger the offline fallback (shown as a notice in the UI).
- `trust proxy` is enabled for rate limiting behind a proxy.
