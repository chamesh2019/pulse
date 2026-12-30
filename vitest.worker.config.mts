import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
    plugins: [
        cloudflareTest({
            config: true,
        }),
    ],
    test: {
        include: ["worker/__tests__/**/*.test.ts"],
    },
});
