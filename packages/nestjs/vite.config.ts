import { defineConfig } from "vite-plus";

export default defineConfig({
  // NestJS decorators are TypeScript's legacy decorators, parameter decorators included.
  oxc: {
    decorator: { legacy: true, emitDecoratorMetadata: true },
  },
  test: {
    include: ["tests/**/*.test.ts"],
  },
  pack: {
    clean: true,
    deps: {
      neverBundle: ["@nestjs/common", "@nestjs/core", "rxjs", "drizzle-orm"],
    },
    dts: {
      oxc: {},
    },
    entry: ["./index.ts"],
    fixedExtension: false,
    format: "esm",
    minify: "dce-only",
    outDir: "./build",
    sourcemap: false,
    target: "esnext",
    treeshake: false,
  },
});
