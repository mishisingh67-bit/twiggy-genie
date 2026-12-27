# Architecture

## System diagram

```text
 MCP clients (Claude Desktop, Cursor, Inspector)        Browser (Genie web app)
            │  Bearer tw_...                                    │  /api/chat (SSE)
            ▼                                                   ▼
      POST /mcp  ◄──────────  Genie agent loop (MCP client, same tools, user's token)
   (per-request McpServer                │  gate() in code: allergen/diet/budget carry-over,
    bound to the user)                   │  confirmation-by-turn, ₹2,000 double confirm
            │                            ▼
            └──────────►  services.ts  (the only place business rules live)
                           │        │
                  guardrails.ts   SQLite (node:sqlite)
                  (allergen, diet,  users, sessions, restaurants, dishes,
                   sanitiser)       carts, cart_items, confirmations, orders, order_events
 REST /api/* ───────────►  the same services.ts
```

If the model API fails (401, 403, 429), Genie swaps to the deterministic offline planner for that turn and shows a notice; the gates and services are unchanged.

## Layers

- `db.ts` SQLite (`node:sqlite`). Every user-owned row carries `user_id` and every query filters on it.
- `services.ts` the only place business rules live. REST (`api.ts`) and MCP (`mcp.ts`) are thin wrappers, so there is no weaker back door.
- `guardrails.ts` allergen/diet checks and the untrusted-text sanitiser. Pure functions, unit-tested.
- `mcp.ts` stateless Streamable HTTP: each POST builds an `McpServer` bound to the authenticated user, so a tool call cannot name another user's data.
- `agent/genie.ts` the agent loop: MCP **client** → `/mcp` with the user's token. The model proposes tool calls; `gate()` approves, rewrites or blocks them in code.
- `agent/scripted.ts` offline deterministic planner, used by tests and evals, and as the fallback when no API key is set or the model API returns 401, 403 or 429.
- `web/index.html` the Genie UI: streaming chat, tool-call trace, live cart and order tracking, and voice input and output through the browser's Web Speech API.

## Data model

| Table | Key columns | Notes |
|---|---|---|
| `users` | `id`, `email` (unique), `password_hash` (scrypt), `diet`, `allergens` (JSON), `budget`, `city`, `address_text`, `lat`, `lng`, `is_eval` | Profile is read server-side and applied to every search and cart action. |
| `sessions` | `token_hash` (SHA-256 of the `tw_` token), `user_id`, `expires_at` | Tokens are never stored in plain text. |
| `restaurants` | `id`, `name`, `city`, `cuisines`, `lat`, `lng`, `rating`, `description`, `is_open_flag`, `open_hour`, `close_hour` | `is_open_flag` from the dataset is authoritative; hours are the fallback. |
| `dishes` | `id`, `restaurant_id`, `name`, `price`, `veg_type`, `jain`, `spice`, `allergens`, `prep_time`, `available` | Missing allergen data fails closed. |
| `carts`, `cart_items` | `user_id` (one cart per user, one restaurant), `dish_id`, `qty` | Every query filters on `user_id`. |
| `confirmations` | `id`, `user_id`, `cart_hash`, `total`, `created_at`, `expires_at`, `used_at`, `snapshot` | Issued by `preview_order`; checked and consumed by `place_order` in one transaction. |
| `orders`, `order_events` | `status`, `items`, `subtotal`, `delivery_fee`, `gst`, `total`, `placed_at`; one event row per status change | Lifecycle: PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED; cancel only in PLACED or ACCEPTED. |

## Why the confirmation id lives in code

A prompt can be argued with; a database row cannot. `preview_order` writes a row {id, user, cart_hash, total, expiry}; `place_order` succeeds only if that row exists for this user, is unused, unexpired and the cart hash still matches, all inside one `BEGIN IMMEDIATE` transaction (so a double submit can't place twice). A newer preview deletes the older id. Injected text, a jailbroken model or a buggy client can at most call `preview_order`, which has no side effect beyond a short-lived id. Genie adds a second lock: the id comes from session state, not from the model, and a yes only counts if the previous assistant turn ended with a fresh preview.

## How Genie decides ask vs act

Rule in the system prompt, backed by code where it can be: act when profile defaults + request give a workable answer (pick the best, say what was picked); ask exactly one question only when there is no usable signal or the decision is the user's (nothing fits; fitting needs relaxing budget/time/spice). Never ask about things in the profile.

Code backing: chat-stated allergens, vegetarian-only and budgets are extracted by regex and injected into every `search`/`add_to_cart`/`preview` call, so even if the model forgets "no peanuts" the server still filters. The ₹2,000 re-ask, the "yes must answer a fresh preview" rule and `OVER_BUDGET` are enforced by code, not by the prompt.

Observed on the real model: for "something nice" it acted instead of asking, so the prompt now says to ask one question when a request names no dish, cuisine, diet or budget. It also invented a per-dish price cap for a quantity order, so the prompt now says never to turn the profile budget into a price cap or divide a budget by a quantity. An empty model reply is retried once and otherwise replaced with a clear message.

## Threat model

| Threat | Defence |
|---|---|
| Allergen/diet mistakes by model or data | server-side filter on every path, fail closed on unknown, keyword scan on name/description |
| Prompt injection in descriptions | sentence-level filter on output; model never sees description fields; tools can't place orders without a user-bound confirmation |
| Order without consent | confirmation id + `confirmWindow` + no same-turn place |
| Large accidental orders | >₹2,000 needs `confirm_high_value` and a second user yes |
| Cross-user access | per-request user binding; same error for unknown and foreign ids |
| Token theft/brute force | tokens random 192-bit, stored hashed, 30-day expiry; scrypt passwords; rate limits on auth |

## Trade-offs and known limits

- **Code gates over prompt rules.** Everything that must never happen (ordering an allergen, ordering without a preview, skipping the ₹2,000 re-ask) is enforced in `services.ts` or `gate()`. The prompt only steers behaviour, so a model mistake becomes a blocked call, not a bad order.
- **Stateless MCP.** One `McpServer` per request, bound to the authenticated user. No sessions and no server push, which is simple and horizontally safe, at the cost of rebuilding the server object per call; resources and notifications are not offered.
- **Bearer tokens, not OAuth.** Fine for Inspector, Cursor and `mcp-remote`. A client that insists on OAuth (for example Claude's native custom-connector screen) would need an OAuth layer.
- **Soft profile budget.** The profile budget is a default; the preview flags `over_default_budget`. A budget stated in chat is enforced. A hard profile budget broke three official intents.
- **One search per turn.** This keeps the loop and quota use bounded, but the agent cannot broaden a failed search in the same turn.
- **Offline planner as fallback.** Deterministic and testable, so the product stays safe when the model is unavailable, but it understands far less language than a model.
- **Free-tier LLM.** Real-model evals cover 9 of 40 official intents, and a long chat can hit the provider's per-minute limit and fall back.
- **Chat history is in memory** (lost on restart). Orders and carts are durable.
- **Order simulator is time-based** (lazy plus a 1 s ticker) with `SIM_SECONDS_PER_MIN` compression.
- **Keyword allergen scan favours false positives** (for example "butter chicken" for dairy) over misses.
- **Dataset:** the official dataset is in `data/` (120 restaurants, 3,000 dishes, six cities). The deterministic synthetic dataset is only a fallback when the official files are unavailable.