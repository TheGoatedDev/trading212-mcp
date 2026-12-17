import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

/** stdio mode: credentials come from the environment (wrap with `pass-cli run` to keep them out of config files). */
export function stdioEnv(runtimeEnv: NodeJS.ProcessEnv = process.env) {
  return createEnv({
    server: {
      T212_API_KEY: z.string().min(1),
      T212_API_SECRET: z.string().min(1),
      T212_ENV: z.enum(["live", "demo"]).default("demo"),
    },
    runtimeEnv,
    emptyStringAsUndefined: true,
  });
}

/** HTTP mode: hosted server with the OAuth login page. */
export function httpEnv(runtimeEnv: NodeJS.ProcessEnv = process.env) {
  return createEnv({
    server: {
      PUBLIC_URL: z.url(),
      ADMIN_PASSWORD_HASH: z.string().startsWith("scrypt$", "Generate with `pnpm hash-password`"),
      ENCRYPTION_KEY: z.string().min(1, "Generate with `openssl rand -base64 32`"),
      DATABASE_PATH: z.string().default("./data/trading212-mcp.db"),
      PORT: z.coerce.number().int().default(3000),
    },
    runtimeEnv,
    emptyStringAsUndefined: true,
  });
}
