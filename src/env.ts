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
