import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as appEntrypoint from "./worker/index.ts" with { type: "cf-worker" };
import * as testEntrypoint from "./worker/wsEntry.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: defineWorker({
    name: "pulse",
    entrypoint: mode === "test" ? testEntrypoint : appEntrypoint,
    compatibilityDate: "2026-12-30",
    compatibilityFlags: ["nodejs_compat"],
    domains: ["pulse.chames.dev"],
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    exports: {
      MeetingRoom: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      ASSETS: bindings.assets(),
    },
  }),
}));
