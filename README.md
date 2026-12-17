# trading212-mcp

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for the [Trading 212 public API](https://docs.trading212.com/api). It exposes every Trading 212 read endpoint as an MCP tool.

It runs two ways:

- **stdio** on your own machine. Credentials come from environment variables.
- **Streamable HTTP**, behind an MCP OAuth 2.1 login page. You enter an admin password and your Trading 212 API key in the browser. The server stores the key encrypted and issues tokens to your MCP client.

The server has no order, cancel or pie-edit tools, so it cannot trade. Give the API key read permissions only as well.

## Tools

| Tool                               | Trading 212 endpoint                                               | Key permission        |
| ---------------------------------- | ------------------------------------------------------------------ | --------------------- |
| `get_account_summary`              | `GET /equity/account/summary`                                      | Account data          |
| `list_positions`, `get_position`   | `GET /equity/positions`                                            | Portfolio             |
| `list_pending_orders`, `get_order` | `GET /equity/orders`, `/equity/orders/{id}`                        | Orders read           |
| `get_order_history`                | `GET /equity/history/orders`                                       | History: orders       |
| `get_dividends`                    | `GET /equity/history/dividends`                                    | History: dividends    |
| `get_transactions`                 | `GET /equity/history/transactions`                                 | History: transactions |
| `list_exports`, `request_export`   | `GET`/`POST /equity/history/exports`                               | History               |
| `search_instruments`               | `GET /equity/metadata/instruments`, cached 1h and filtered locally | Metadata              |
| `list_exchanges`                   | `GET /equity/metadata/exchanges`, cached 1h                        | Metadata              |
| `list_pies`, `get_pie`             | `GET /equity/pies`, `/equity/pies/{id}` (deprecated upstream)      | Pies read             |

`request_export` asks Trading 212 to build a CSV report. It doesn't change your account.

History tools fetch up to `maxPages` pages per call (default 3, maximum 10, 50 items each). They return a `nextCursor` you can pass back to continue.

**Rate limits.** When a GET hits the rate limit and the reset is 5 seconds away or less, the server waits and retries once. Otherwise the tool returns an error with the reset time. POST requests are never retried.

## Use it locally (stdio)

Requires Node 24 or later and pnpm. The package is not on npm yet, so build it from source:

```sh
git clone https://github.com/TheGoatedDev/trading212-mcp && cd trading212-mcp
pnpm install && pnpm build
claude mcp add trading212 \
  -e T212_API_KEY=... -e T212_API_SECRET=... -e T212_ENV=live \
  -- node "$PWD/dist/stdio.js"
```

`T212_ENV` is `live` or `demo`; the default is `demo`.

To keep the key out of config files, store it in a secret manager and launch through its wrapper. With Proton Pass:

```sh
T212_API_KEY='pass://Infra/Trading 212/username' \
T212_API_SECRET='pass://Infra/Trading 212/password' \
pass-cli run -- node /path/to/trading212-mcp/dist/stdio.js
```

## Host it (Streamable HTTP + OAuth)

```sh
docker build -t trading212-mcp .
docker run -p 3000:3000 -v t212-data:/data \
  -e PUBLIC_URL=https://t212.example.com \
  -e ADMIN_PASSWORD_HASH="$(pnpm -s hash-password 'your long admin password')" \
  -e ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  trading212-mcp
```

| Variable                                                       | Purpose                                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                                                   | The public HTTPS origin. It is the OAuth issuer, and the MCP endpoint is `PUBLIC_URL/mcp`.                          |
| `ADMIN_PASSWORD_HASH`                                          | The scrypt hash from `pnpm hash-password`. The login page asks for this password.                                   |
| `ENCRYPTION_KEY`                                               | 32 random bytes in base64. Encrypts the stored Trading 212 key and secret. If you change it, you must log in again. |
| `DATABASE_PATH`                                                | SQLite file (default `/data/trading212-mcp.db`).                                                                    |
| `PORT`                                                         | Listen port (default `3000`).                                                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT` and the other `OTEL_*` variables | Optional OTLP trace export.                                                                                         |

To connect, add `https://your-host/mcp` in your MCP client, for example `claude mcp add --transport http trading212 https://your-host/mcp`. The client opens the login page:

1. Enter the admin password.
2. Pick the live or demo account and enter the Trading 212 API key and secret. The server checks them against Trading 212 before storing them.
3. Approve. The client then receives its tokens.

Later logins can leave the key fields empty to keep the stored key. Entering a new key revokes every token issued before.

### Security model

- **One owner.** The hosted instance stores one Trading 212 credential.
- **Encryption.** The key and secret are encrypted with AES-256-GCM. OAuth codes and tokens are stored only as SHA-256 hashes.
- **Tokens.** Access tokens last 1 hour. Refresh tokens last 30 days and change on every use.
- **Login limits.** After 5 failed admin-password attempts, an IP is locked out for 15 minutes. After 20 failures from any mix of IPs, the login page locks for everyone for 15 minutes. The IP comes from `CF-Connecting-IP`, so deploy behind Cloudflare, or change `clientIp` for your proxy.
- **Telemetry.** It never records request bodies, the `Authorization` header, keys, secrets or tokens. A test enforces this.
- **IP lock.** You can lock the Trading 212 key to your server's IP in Trading 212's API settings. Use a separate, unlocked key for stdio on your laptop.

## Develop

```sh
pnpm install
pnpm test          # unit and integration tests
pnpm typecheck && pnpm lint
pnpm dev:stdio     # stdio server from source
pnpm dev:http      # HTTP server from source (needs the HTTP variables above)
pnpm gen:t212      # regenerate types from spec/t212-openapi.yaml
T212_SMOKE_ENV=live T212_SMOKE_KEY=... T212_SMOKE_SECRET=... pnpm vitest run test/smoke.test.ts
```

The smoke test makes GET requests only, against a real account. It is opt-in and never runs in CI.

## License

MIT
