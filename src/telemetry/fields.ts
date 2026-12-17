/** Every app.* key on a wide event, declared once. Add a line here in the same change as a new field. */
export interface EventFields {
  "app.mcp.tool": string;
  "app.mcp.transport": "stdio" | "http";
  "app.mcp.client_name": string;
  "app.mcp.tool_error": boolean;
  "app.t212.env": "live" | "demo";
  "app.t212.endpoint": string;
  "app.t212.status_code": number;
  "app.t212.ratelimit_remaining": number;
  "app.t212.retry_count": number;
  "app.t212.page_count": number;
  "app.t212.error_code": string;
  "app.cache.hit": boolean;
  "app.http_client.call_count": number;
  "app.http_client.duration_ms": number;
  "app.oauth.client_id": string;
  "app.auth.result":
    | "ok"
    | "bad_password"
    | "rate_limited"
    | "expired_request"
    | "bad_t212_credentials"
    | "missing_credentials"
    | "t212_error";
  "app.auth.credential_replaced": boolean;
  "app.error.code": string;
  "error.type": string;
}
