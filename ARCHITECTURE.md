# Architecture

## Layers
- `db.ts` SQLite (`node:sqlite`). Tables: users, sessions (hashed tokens), restaurants, dishes, carts/cart_items, confirmations, orders, order_events. Every user-owned row carries `user_id` and every query filters on it.
- `services.ts` the only place business rules live. REST (`api.ts`) and MCP (`mcp.ts`) are thin wrappers, so there is no weaker back door.
- `guardrails.ts` allergen/diet checks and the untrusted-text sanitiser. Pure functions, unit-tested.
- `mcp.ts` stateless Streamable HTTP: each POST builds an `McpServer` bound to the authenticated user, so a tool call cannot name another user's data.
- `agent/genie.ts` the agent loop: MCP **client** → `/mcp` with the user's token. Model proposes tool calls; `gate()` approves, rewrites or blocks them in code.
- `agent/scripted.ts` offline deterministic planner, used by tests/evals (and as a fallback when no API key is set).

## Why the confirmation id lives in code
A prompt can be argued with; a database row cannot. `preview_order` writes a row {id, user, cart_hash, total, expiry}; `place_order` succeeds only if that row exists for this user, is unused, unexpired and the cart hash still matches, all inside one `BEGIN IMMEDIATE` transaction (so a double submit can't place twice). A newer preview deletes the older id. Injected text, a jailbroken model or a buggy client can at most call `preview_order`, which has no side effect beyond a short-lived id. Genie adds a second lock: the id comes from session state, not from the model, and a yes only counts if the previous assistant turn ended with a fresh preview.

## How Genie decides ask vs act
Rule in the system prompt, backed by code where it can be: act when profile defaults + request give a workable answer (pick the best, say what was picked); ask exactly one question only when there is no usable signal or the decision is the user's (nothing fits; fitting needs relaxing budget/time/spice). Never ask about things in the profile. Code backing: chat-stated allergens, vegetarian-only and budgets are extracted by regex and injected into every `search`/`add_to_cart`/`preview` call, so even if the model forgets "no peanuts" the server still filters.

## Threat model
| Threat | Defence |
|---|---|
| Allergen/diet mistakes by model or data | server-side filter on every path, fail closed on unknown, keyword scan on name/description |
| Prompt injection in descriptions | sentence-level filter on output; model never sees description fields; tools can't place orders without a user-bound confirmation |
| Order without consent | confirmation id + `confirmWindow` + no same-turn place |
| Large accidental orders | >₹2,000 needs `confirm_high_value` and a second user yes |
| Cross-user access | per-request user binding; same error for unknown and foreign ids |
| Token theft/brute force | tokens random 192-bit, stored hashed, 30-day expiry; scrypt passwords; rate limits on auth |

## Known limits / trade-offs
- Stateless MCP (no sessions, no server push). Simple and horizontally safe; resources/notifications not offered.
- Bearer tokens, not OAuth. Fine for Inspector/Cursor/mcp-remote; Claude's native custom-connector UI would need an OAuth layer.
- Genie chat history is in memory (lost on restart). Orders/carts are durable.
- Order simulator is time-based (lazy + 1 s ticker) with `SIM_SECONDS_PER_MIN` compression.
- Keyword allergen scan favours false positives (e.g. "butter chicken" for dairy) over misses.
- The official dataset is included in `data/`: 120 restaurants and 3,000 dishes across six cities. The deterministic synthetic dataset is used only as a fallback when the official files are unavailable.
