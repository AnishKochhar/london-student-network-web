import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
    esbuild: { jsx: "automatic" },
    test: {
        globals: true,
        environment: "node",
        setupFiles: ["./vitest.setup.ts"],
        include: ["**/*.test.ts"],
        exclude: ["node_modules", ".next"],
    },
    resolve: {
        alias: {
            "@": path.resolve(__dirname, "./"),
        },
    },
});
