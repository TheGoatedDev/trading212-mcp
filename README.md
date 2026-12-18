<div align="center">

<img src="docs/logo.svg" width="112" alt="">

# trading212-mcp

**Let your AI agent read your Trading 212 portfolio. It can read everything and trade nothing.**

[![CI](https://github.com/TheGoatedDev/trading212-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/TheGoatedDev/trading212-mcp/actions/workflows/ci.yml) [![MCP](https://img.shields.io/badge/MCP-stdio%20%7C%20HTTP-14161a)](https://modelcontextprotocol.io) [![Node 24](https://img.shields.io/badge/node-24-22c55e?logo=nodedotjs&logoColor=white)](https://nodejs.org) [![License: MIT](https://img.shields.io/badge/license-MIT-14161a)](LICENSE)

[Quick start](#quick-start) · [Tools](#tools) · [Host it](#host-it) · [Security](#security) · [Develop](#develop)

</div>

<br>

```json
{
  "mcpServers": {
    "trading212": { "url": "https://t212.example.com/mcp" }
  }
}
```

> Which of my positions are down more than 10%, and what have they paid in dividends this year?

trading212-mcp is a [Model Context Protocol](https://modelcontextprotocol.io) server for the [Trading 212 public API](https://docs.trading212.com/api). Every read endpoint Trading 212 offers is an MCP tool: account cash, positions, orders, order history, dividends, transactions, CSV exports, instruments, exchanges and pies.

- **Read-only by construction.** There are no order, cancel or pie-edit tools, so a prompt can't place a trade.
- **Runs on your laptop or a server.** Use stdio with environment variables, or Streamable HTTP behind an OAuth 2.1 login page.
- **Your key stays yours.** The hosted server encrypts it with AES-256-GCM and stores tokens only as hashes.
- **Polite to rate limits.** A GET that hits a limit resetting within 5 seconds waits and retries once. Otherwise you get the reset time back.
- **Paged history.** History tools fetch up to 10 pages per call and return a `nextCursor` for the rest.
- **Traced.** One OpenTelemetry span per tool call, with no keys, tokens or request bodies in it.

> [!TIP]
> Give the Trading 212 API key read permissions only. The server can't trade, and a read-only key means a leaked key can't either.

## Quick start

You need Node 24 and pnpm. The package isn't on npm yet, so build from source:

```sh
git clone https://github.com/TheGoatedDev/trading212-mcp && cd trading212-mcp
pnpm install && pnpm build
```

Then add it to any MCP client (Claude Code, Claude Desktop, Cursor, VS Code, Codex, ...). Most take this JSON:

```json
{
  "mcpServers": {
    "trading212": {
      "command": "node",
      "args": ["/path/to/trading212-mcp/dist/stdio.js"],
      "env": { "T212_API_KEY": "...", "T212_API_SECRET": "...", "T212_ENV": "live" }
    }
  }
}
```

With Claude Code: `claude mcp add trading212 -e T212_API_KEY=... -e T212_API_SECRET=... -e T212_ENV=live -- node "$PWD/dist/stdio.js"`.

`T212_ENV` is `live` or `demo` (default `demo`). Create the key in the Trading 212 app under Settings, API.

To keep the key out of config files, launch through a secret manager. With Proton Pass:

```sh
T212_API_KEY='pass://Infra/Trading 212/username' \
T212_API_SECRET='pass://Infra/Trading 212/password' \
pass-cli run -- node /path/to/trading212-mcp/dist/stdio.js
```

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

`request_export` asks Trading 212 to build a CSV report. It doesn't change your account. A missing position, order or pie returns `found: false` instead of an error.

## Host it

Run the HTTP server once and connect from any MCP client, on any machine.

```sh
docker build -t trading212-mcp .
docker run -p 3000:3000 -v t212-data:/data \
  -e PUBLIC_URL=https://t212.example.com \
  -e ADMIN_PASSWORD_HASH="$(pnpm -s hash-password 'your long admin password')" \
  -e ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  trading212-mcp
```

Then add `https://t212.example.com/mcp` as a remote (Streamable HTTP) server in your MCP client, for example `claude mcp add --transport http trading212 https://t212.example.com/mcp`. The client opens the login page:

1. Enter the admin password.
2. Pick live or demo and enter the Trading 212 key and secret. The server checks them with Trading 212 before storing them.
3. Approve. The client gets its tokens.

Later logins can leave the key fields empty to keep the stored key. Entering a new key revokes every token issued before it.

<details>
<summary><b>Environment variables</b></summary>

| Variable                                                       | Purpose                                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                                                   | The public HTTPS origin. It is the OAuth issuer, and the MCP endpoint is `PUBLIC_URL/mcp`.                          |
| `ADMIN_PASSWORD_HASH`                                          | The scrypt hash from `pnpm hash-password`. The login page asks for this password.                                   |
| `ENCRYPTION_KEY`                                               | 32 random bytes in base64. Encrypts the stored Trading 212 key and secret. If you change it, you must log in again. |
| `DATABASE_PATH`                                                | SQLite file (default `/data/trading212-mcp.db`).                                                                    |
| `PORT`                                                         | Listen port (default `3000`).                                                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT` and the other `OTEL_*` variables | Optional OTLP trace export.                                                                                         |

</details>

## Security

- One owner. The hosted instance stores one Trading 212 credential and has one admin password.
- Access tokens last 1 hour. Refresh tokens last 30 days and rotate on every use.
- 5 failed passwords lock an IP out for 15 minutes. 20 failures from any mix of IPs lock the login page for everyone for 15 minutes.
- The client IP comes from `CF-Connecting-IP`, so deploy behind Cloudflare or change `clientIp` in `src/http/app.tsx` for your proxy.
- Telemetry never records request bodies, the `Authorization` header, keys, secrets or tokens. A test enforces this.

> [!IMPORTANT]
> Lock the hosted server's Trading 212 key to the server's IP in Trading 212's API settings. Use a separate key for stdio on your laptop.

## Develop

```sh
pnpm install
pnpm test          # unit and integration tests
pnpm typecheck && pnpm lint
pnpm dev:stdio     # stdio server from source
pnpm dev:http      # HTTP server from source (needs the variables above)
pnpm gen:t212      # regenerate types from spec/t212-openapi.yaml
```

Tests run against an injected fake `fetch` and never touch a real account. The opt-in smoke test makes GET requests against a real one and never runs in CI:

```sh
T212_SMOKE_ENV=live T212_SMOKE_KEY=... T212_SMOKE_SECRET=... pnpm vitest run test/smoke.test.ts
```

## License

MIT

<div align="center">
<br>
<sub>Independent project. Not affiliated with Trading 212.</sub>
</div>
