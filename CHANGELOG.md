# Changelog

## 1.0.0 (2026-12-18)


### Features

* add streamable HTTP transport behind an MCP OAuth 2.1 login page ([32d13e3](https://github.com/TheGoatedDev/trading212-mcp/commit/32d13e3be4adccc96eeee440113ba4414404442d))
* emit OpenTelemetry wide events for tool calls and HTTP requests ([52ace97](https://github.com/TheGoatedDev/trading212-mcp/commit/52ace976f4d2bcf0f59527c4b6d7ea53a8d5295e))
* read-only Trading 212 MCP server over stdio ([c8d3d4a](https://github.com/TheGoatedDev/trading212-mcp/commit/c8d3d4a1ea7997a2873448c3eccf4c79d0f24d23))


### Bug Fixes

* flush buffered spans when the stdio process exits without a signal ([682fbc1](https://github.com/TheGoatedDev/trading212-mcp/commit/682fbc110617a0fd78bec5dd86da0a47878fcab3))
* return found:false when Trading 212 answers 404 for a position, order or pie ([b274ecb](https://github.com/TheGoatedDev/trading212-mcp/commit/b274ecb4fef4772d6dfd48cab58887b5c332910c))
* stop spoofed X-Forwarded-For from bypassing the login lockout ([8e7c583](https://github.com/TheGoatedDev/trading212-mcp/commit/8e7c5832fa90b9f7440962b47ce14c56ad894f39))
