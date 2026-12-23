export class ToolError extends Error {
  constructor(public code: string, message: string, public details?: Record<string, unknown>) { super(message); }
  toJSON() { return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) }; }
}
export const HTTP_STATUS: Record<string, number> = {
  INVALID_INPUT: 400, UNAUTHENTICATED: 401, BAD_CREDENTIALS: 401, NOT_FOUND: 404, EMAIL_TAKEN: 409, RATE_LIMITED: 429,
};
