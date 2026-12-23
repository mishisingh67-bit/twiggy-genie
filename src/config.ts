// All tunables in one place. Everything is overridable by env so tests/evals can speed things up.
export const config = {
  port: Number(process.env.PORT || 8787),
  dbPath: process.env.DB_PATH || 'twiggy.db',
  /** Real seconds per simulated minute for the order simulator. 3 => a 30 min order finishes in ~90s. */
  simSecondsPerMinute: Number(process.env.SIM_SECONDS_PER_MIN || 3),
  confirmationTtlSeconds: Number(process.env.CONFIRMATION_TTL_S || 300),
  highValueThreshold: Number(process.env.HIGH_VALUE_THRESHOLD || 2000),
  deliveryRadiusKm: 15,
  enableEvalToken: (process.env.ENABLE_EVAL_TOKEN ?? 'true') !== 'false',
  sessionTtlDays: 30,
  llm: {
    baseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
    priceInPerM: Number(process.env.LLM_PRICE_IN_PER_M || 0),
    priceOutPerM: Number(process.env.LLM_PRICE_OUT_PER_M || 0),
  },
  mcpInternalUrl: process.env.MCP_INTERNAL_URL || '',
};
