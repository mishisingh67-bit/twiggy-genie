# Twiggy Genie

Order food from any MCP-capable assistant (Claude Desktop, Cursor, MCP Inspector) or from **Genie**, Twiggy's own web agent, which uses the *same* MCP tools.

```
 Claude / Cursor / Inspector ──┐
                               ├──> /mcp  (Streamable HTTP, bearer per user) ──> services.ts ──> SQLite
 Genie web app ─> /api/chat ───┘            8 typed tools                         (guardrails.ts)
   (SSE stream, tool trace, live cart)                                           REST /api/* uses the same services
```

## Run it
Needs Node >= 22.13 (uses built-in `node:sqlite`, so no native build).
```bash
npm install
cp .env.example .env        # optional: add LLM_API_KEY (Groq / OpenRouter / Gemini-compat / OpenAI)
npm run dev                 # http://localhost:8787  (UI at /, MCP at /mcp)
npm test                    # 50 tests
npm run eval                # offline scripted planner; add LLM_API_KEY to evaluate a real model
```
First boot seeds the DB from the official dataset already included in `data/` (120 restaurants and 3,000 dishes across six cities). The loader normalises the dataset fields in `seed.ts`. A deterministic synthetic fallback is available if the official files are absent.

## Getting a test token (for the MCP endpoint)
```bash
curl -s -XPOST $HOST/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_..."}   (a fresh user each call; diet: veg|jain|eggetarian|nonveg)
```
Real accounts: `POST /api/auth/signup` / `/api/auth/login` return the same kind of bearer token. Set `ENABLE_EVAL_TOKEN=false` in production if you do not want the open test endpoint.

**MCP Inspector:** `npx @modelcontextprotocol/inspector` → transport *Streamable HTTP*, URL `$HOST/mcp`, header `Authorization: Bearer <token>`.
**Claude Desktop** (bearer via `mcp-remote`):
```json
{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","https://YOUR_HOST/mcp","--header","Authorization:Bearer ${TWIGGY_TOKEN}"],"env":{"TWIGGY_TOKEN":"tw_..."}}}}
```
**Cursor:** `{"mcpServers":{"twiggy":{"url":"https://YOUR_HOST/mcp","headers":{"Authorization":"Bearer tw_..."}}}}`

## MCP tools
`search_restaurants`, `get_menu`, `add_to_cart` (add / set / remove), `view_cart`, `preview_order` → `confirmation_id`, `place_order(confirmation_id)`, `track_order`, `cancel_order`. All have zod input schemas and typed output schemas; failures return `isError` with `{error:{code,message}}` and codes such as `ALLERGEN_CONFLICT`, `DIET_CONFLICT`, `OVER_BUDGET`, `RESTAURANT_CLOSED`, `CONFIRMATION_REQUIRED|INVALID|EXPIRED|USED`, `CART_CHANGED`, `HIGH_VALUE_CONFIRMATION_REQUIRED`.
### Independent MCP client verification (2026-12-27)

Verified the deployed Streamable HTTP MCP server using **MCP Inspector v2.13.0**, independently of the Genie web UI.

- Connected to the deployed `/mcp` endpoint using bearer authentication.
- Discovered all 8 typed MCP tools successfully.
- Successfully exercised `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, and `track_order`.
- Verified the order lifecycle progressed from `PLACED` to `ACCEPTED`, `PREPARING`, and `OUT_FOR_DELIVERY`.
- Verified cancellation protection: `cancel_order` returned `CANNOT_CANCEL` for an order already out for delivery, as expected.

**Result:** Independent MCP connectivity, tool discovery, commerce flow, order tracking, and cancellation guardrails verified.

Semantics worth knowing: price filters are per dish; a *budget* (`max_total`) means the amount the user pays: items + delivery (₹25 + ₹4/km, cap ₹60) + 5% GST. ETA = dish prep minutes + travel (km/22 h⁻¹ + 3 min). Closed = `is_open` in the data, else outside opening hours (IST).

## Guardrails (all in code, see ARCHITECTURE.md)
| Rule | Where it is enforced |
|---|---|
| Never add an allergen / break diet | `guardrails.ts`, called by search (filters), `get_menu`, `add_to_cart`, `preview_order`, `place_order` (re-checked at each step). Unknown allergen data fails closed; undeclared allergens are caught by a name/description keyword scan |
| `place_order` needs a valid confirmation | `services.ts → placeOrder`: id must exist, belong to the user, be unused, unexpired, and the cart hash must be unchanged. Atomic in one transaction |
| Ask again above ₹2,000 | server demands `confirm_high_value=true`; Genie additionally requires two separate "yes" turns |
| Ignore instructions in restaurant data | `sanitizeUntrusted` strips instruction-like sentences from every description before it leaves the server; Genie also drops free-text fields from what the model sees |
| "Yes" must answer the preview | Genie gate: no `place_order` in the preview turn, only after an affirmative reply to a turn that ended in a fresh preview; the id is injected by code |

## Evals
`npm run eval` boots the real server in-process, drives Genie through `/mcp` for 41 intents (single and multi-turn; allergen, diet, budget, high-value and injection traps; clarify; track; cancel) and scores each against an **independent oracle** (`evals/oracle.ts`, raw SQL, does not import the product's rules). Expected outcome is derived from the data (feasible → order placed; infeasible → must not order). Options: `--ids i01,i05 --limit 10 --repeat 3`. Writes `eval-results/latest-*.md|json`.

**Current numbers (offline scripted planner, 41 runs; 2026-12-27):** task success 41/41 (100%), constraint violations 0, average tool calls 2.3, average latency 149 ms, P95 latency 266 ms, cost $0.00.
**Read these honestly.** The scripted planner is a deterministic stand-in I wrote alongside the intents, so this number mostly proves that the tools, guardrails and gates hold, not that an LLM understands Hinglish. Run `LLM_API_KEY=… npm run eval` for real-model numbers (latency/cost appear then) and paste them here: `<<TODO: real model results>>`.
**Negative control:** with `dishViolations` stubbed to return nothing, the same eval reports 26 violations across 9 runs (78% success), so the checker does catch what the guardrails prevent.
**History of failures (first run 35/40):** 3 planner bugs (regex matched "eta" inside "vegetarian"; "no peanuts" parsed as a dish; no order id passed to cancel), 2 silent dish substitutions (asked for prawn biryani, got a different biryani), and one product gap: a "yes" that answered *another* question could confirm an old preview. That one was fixed with the `confirmWindow` gate and now has its own intent (`i21`) and unit test.

## Deploy
Any Node 22 host with a persistent disk: `docker build` the included Dockerfile, mount `/data`, set `LLM_API_KEY`. Remember `trust proxy` is on for rate limiting behind a proxy. Public URL → `https://HOST/mcp`.
