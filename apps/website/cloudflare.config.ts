import { bindings, defineConfig } from "cf/config";
import { localDatabaseId } from "./scripts/local-database.ts";

export default defineConfig(({ mode }) => ({
  worker: {
    name: "kick-website",
    compatibilityDate: "2026-12-12",
    entrypoint: "./worker/index.ts",
    assets: { runWorkerFirst: ["/api/*"] },
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: false },
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
    env: {
      DB: bindings.d1({
        name: "kick-waitlist",
        id: mode === "development" ? localDatabaseId : process.env.WAITLIST_DATABASE_ID,
      }),
      SIGNUPS: bindings.rateLimit({ namespace: process.env.WAITLIST_RATE_LIMIT_NAMESPACE || "1", simple: { limit: 10, period: 60 } }),
      TURNSTILE_SECRET: bindings.secret(),
      TURNSTILE_HOSTNAMES: bindings.text(process.env.TURNSTILE_HOSTNAMES ?? ""),
    },
  },
}));
