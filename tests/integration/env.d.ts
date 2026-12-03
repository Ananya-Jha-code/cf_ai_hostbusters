/// <reference types="@cloudflare/vitest-plugin/types" />

// Bindings declared in vitest.workers.config.ts. AI is absent on purpose.
declare module "cloudflare:workers" {
  interface ProvidedEnv {
    SweepAgent: DurableObjectNamespace<import("../../src/server").SweepAgent>;
  }
}
