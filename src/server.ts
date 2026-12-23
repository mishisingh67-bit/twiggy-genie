import { config } from './config.js';
import { openDb } from './db.js';
import { seedDatabase } from './seed.js';
import { createApp } from './api.js';
import { tickAll } from './services.js';

openDb();
console.log('[twiggy]', seedDatabase());
const app = createApp();
setInterval(() => { try { tickAll(); } catch (e) { console.error('[sim]', e); } }, 1000).unref();
app.listen(config.port, () => console.log(`[twiggy] http://localhost:${config.port}  (MCP: /mcp, UI: /)`));
