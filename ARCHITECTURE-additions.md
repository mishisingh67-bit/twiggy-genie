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

If the model API fails (401, 403, 429), Genie swaps to the deterministic offline planner for that turn; the gates and services are unchanged.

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

## Trade-offs

- **Code gates over prompt rules.** Everything that must never happen (ordering an allergen, ordering without a preview, skipping the ₹2,000 re-ask) is enforced in `services.ts` or `gate()`. The prompt only steers behaviour, so a model mistake becomes a blocked call, not a bad order.
- **Stateless MCP.** One `McpServer` per request, bound to the authenticated user. That removes session state and cross-user leaks, at the cost of rebuilding the server object per call.
- **Soft profile budget.** The profile budget is a default; the preview flags `over_default_budget`. A budget stated in chat is enforced. A hard profile budget broke three official intents.
- **One search per turn.** This keeps the loop and quota use bounded, but the agent cannot broaden a failed search in the same turn.
- **Offline planner as fallback.** Deterministic and testable, so the product stays safe when the model is unavailable, but it understands far less language than a model.
- **Free-tier LLM.** Real-model evals cover 9 of 40 official intents, and a long chat can hit the provider's per-minute limit and fall back.
