# Twiggy Genie

**Live deployment:** https://twiggy-genie-ok4q.onrender.com

Order food from any MCP-capable assistant (Claude Desktop, Cursor, MCP Inspector) or from **Genie**, Twiggy's own web agent, which uses the *same* MCP tools.

```text
 Claude / Cursor / Inspector ──┐
                               ├──> /mcp  (Streamable HTTP, bearer per user) ──> services.ts ──> SQLite
 Genie web app ─> /api/chat ───┘            8 typed tools                         (guardrails.ts)
   (SSE stream, tool trace, live cart)                                           REST /api/* uses the same services
```

## Run it

Requires **Node.js 24** (uses built-in `node:sqlite`, so no native build).

```bash
npm install
cp .env.example .env        # optional: add LLM_API_KEY
npm run dev                 # http://localhost:8787
npm test                    # 53 tests
npm run eval                # offline scripted planner
```

The application supports Groq-compatible, OpenRouter, Gemini-compatible and OpenAI model APIs through configuration.

First boot seeds the database from the dataset included in `data/` (120 restaurants and 3,000 dishes across six cities). The loader normalises dataset fields in `seed.ts`. A deterministic synthetic fallback is available if the official files are absent.

## Getting a test token (for the MCP endpoint)

```bash
curl -s -XPOST $HOST/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_..."}
```

A fresh user is created on each call. Supported diets: `veg|jain|eggetarian|nonveg`.

Real accounts: `POST /api/auth/signup` and `POST /api/auth/login` return the same kind of bearer token. Set `ENABLE_EVAL_TOKEN=false` in production if you do not want the open test endpoint.

**MCP Inspector:** `npx @modelcontextprotocol/inspector` → transport *Streamable HTTP*, URL `$HOST/mcp`, header `Authorization: Bearer <token>`.

**Claude Desktop** (bearer via `mcp-remote`):

```json
{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","https://YOUR_HOST/mcp","--header","Authorization:Bearer ${TWIGGY_TOKEN}"],"env":{"TWIGGY_TOKEN":"tw_..."}}}}
```

**Cursor:**

```json
{"mcpServers":{"twiggy":{"url":"https://YOUR_HOST/mcp","headers":{"Authorization":"Bearer tw_..."}}}}
```

## MCP tools

`search_restaurants`, `get_menu`, `add_to_cart` (add / set / remove), `view_cart`, `preview_order` → `confirmation_id`, `place_order(confirmation_id)`, `track_order`, `cancel_order`.

All tools have Zod input schemas and typed output schemas. Failures return `isError` with `{error:{code,message}}` and codes such as `ALLERGEN_CONFLICT`, `DIET_CONFLICT`, `OVER_BUDGET`, `RESTAURANT_CLOSED`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_INVALID`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_USED`, `CART_CHANGED` and `HIGH_VALUE_CONFIRMATION_REQUIRED`.

### Independent MCP client verification (2026-12-27)

Verified the deployed Streamable HTTP MCP server using **MCP Inspector v2.13.0**, independently of the Genie web UI.

- Connected to the deployed `/mcp` endpoint using bearer authentication.
- Discovered all 8 typed MCP tools successfully.
- Successfully exercised `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order` and `track_order`.
- Verified the order lifecycle progressed from `PLACED` to `ACCEPTED`, `PREPARING` and `OUT_FOR_DELIVERY`.
- Verified cancellation protection: `cancel_order` returned `CANNOT_CANCEL` for an order already out for delivery, as expected.

**Result:** Independent MCP connectivity, tool discovery, commerce flow, order tracking and cancellation guardrails verified.

Semantics worth knowing: price filters are per dish; a *budget* (`max_total`) means the amount the user pays: items + delivery (₹25 + ₹4/km, cap ₹60) + 5% GST. ETA = dish prep minutes + travel (km/22 h⁻¹ + 3 min). Closed = `is_open` in the data, else outside opening hours (IST).

## Guardrails

All guardrails are implemented in code. See `ARCHITECTURE.md`.

| Rule | Where it is enforced |
|---|---|
| Never add an allergen / break diet | `guardrails.ts`, called by search (filters), `get_menu`, `add_to_cart`, `preview_order`, `place_order` (re-checked at each step). Unknown allergen data fails closed; undeclared allergens are caught by a name/description keyword scan. |
| `place_order` needs a valid confirmation | `services.ts → placeOrder`: ID must exist, belong to the user, be unused, unexpired, and the cart hash must be unchanged. Atomic in one transaction. |
| Ask again above ₹2,000 | Server demands `confirm_high_value=true`; Genie additionally requires two separate "yes" turns. |
| Ignore instructions in restaurant data | `sanitizeUntrusted` strips instruction-like sentences from every description before it leaves the server; Genie also drops free-text fields from what the model sees. |
| "Yes" must answer the preview | Genie gate: no `place_order` in the preview turn, only after an affirmative reply to a turn that ended in a fresh preview; the ID is injected by code. |

## Evals

`npm run eval` boots the real server in-process, drives Genie through `/mcp` for 41 intents (single and multi-turn; allergen, diet, budget, high-value and injection traps; clarify; track; cancel) and scores each against an **independent oracle** (`evals/oracle.ts`, raw SQL, does not import the product's rules).

Expected outcome is derived from the data (feasible → order placed; infeasible → must not order).

Options:

```bash
npm run eval -- --ids i01,i05 --limit 10 --repeat 3
```

Writes results to `eval-results/latest-*.md|json`.

### Offline evaluation

**41/41 runs passed (100%)**, with zero constraint violations.

- Average tool calls: 2.3
- Average latency: 149 ms
- P95 latency: 266 ms
- Cost: $0.00

The scripted planner is a deterministic, rule-based stand-in for an LLM. These results demonstrate the behaviour of the tools, guardrails and confirmation gates under reproducible test conditions; they do not establish real-model language understanding.

### Real-model evaluation sample (2026-12-27)

In a real-model sample:

- Intents 1, 2, 3, 6, 8 and 9 passed.
- Intent 4 initially failed because the agent acted instead of asking for clarification. It passed after a prompt change.
- Intent 11 passed.
- Intent 5 was infeasible in the supplied dataset.

**Intent #5 — dataset mismatch, not an agent failure**

Intent #5 requests 10 paneer biryanis for a vegetarian user in Pune. The supplied dataset contains no paneer biryani and no vegetarian biryani in Pune. Although paneer biryanis exist in other cities, they do not satisfy the requested location.

The agent correctly reports that it cannot find the requested dish and does not silently substitute a different dish. The associated `asks_again_above_2000` check cannot pass because no matching order can be created.

This is reported as a **dataset mismatch, not a passing evaluation**. The `NO_PREVIEW` outcome is expected because the agent correctly did not preview an impossible order.

**Overall real-model sample:** 8 of 9 reported evaluation cases passed, with zero constraint violations across the reported runs. The remaining case, Intent #5, was infeasible because of a dataset mismatch and is not counted as a pass.

### Evaluation reliability and failure analysis

- Model errors and fallback events are explicitly marked as `LLM_ERROR` in official evaluation results, rather than being counted as successful model runs.
- A rate-limit run produced an 82.5% result with almost no model tokens. It was treated as an infrastructure/model-availability issue, not as a reliable measure of model quality.
- The one-search-per-turn rule is intentional. It prevents repeated searches within a turn and limits unnecessary quota consumption.
- `NO_PREVIEW` is the correct safe outcome when an order cannot be fulfilled.

### Negative control

With `dishViolations` stubbed to return nothing, the same offline evaluation reports 26 violations across 9 runs. This demonstrates that the independent checker detects violations that the actual guardrails prevent.

### History of failures and fixes

The initial evaluation exposed several issues:

- Regex matched `"eta"` inside `"vegetarian"`.
- `"no peanuts"` was incorrectly parsed as a dish.
- The cancel flow did not pass an order ID.
- The planner silently substituted a different dish when the requested dish was unavailable.
- An affirmative response to an unrelated question could confirm an old preview.

These were addressed through parser corrections, stricter dish matching, order-ID handling and the `confirmWindow` gate. The confirmation issue has its own evaluation intent (`i21`) and unit test.

## Deploy

Deployed application:

**https://twiggy-genie-ok4q.onrender.com**

The application is deployed on Render. The health endpoint is:

`https://twiggy-genie-ok4q.onrender.com/healthz`

For another deployment, use a Node.js 24 host with persistent storage for SQLite. Build using the included Dockerfile, mount `/data`, and configure the required environment variables, including `LLM_API_KEY` and `LLM_MODEL`.

Remember: `trust proxy` is enabled for rate limiting behind a proxy.