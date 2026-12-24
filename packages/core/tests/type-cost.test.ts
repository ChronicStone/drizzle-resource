import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

// Type-checking cost of `defineResource({ views })`, counted in type instantiations: the number
// TypeScript reports with --extendedDiagnostics, steady across machines, unlike time. Views
// used to cost ~69k here (about a quarter of a 240-table API's check); they now cost ~6k.
const VIEWS_BUDGET = 20_000;

const root = fileURLToPath(new URL("..", import.meta.url));
const base = `${root}tests/fixtures/type-cost.base.fixture.ts`;
const views = `${root}tests/fixtures/type-cost.views.fixture.ts`;

function compilerOptions(): ts.CompilerOptions {
  const config = ts.getParsedCommandLineOfConfigFile(`${root}tsconfig.typecheck.json`, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  });
  if (!config) throw new Error("tsconfig.typecheck.json did not parse");
  return { ...config.options, noEmit: true };
}

function check(file: string) {
  const program = ts.createProgram([file], compilerOptions());
  const errors = ts
    .getPreEmitDiagnostics(program)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  return { errors, instantiations: program.getInstantiationCount() };
}

describe("type-checking cost", () => {
  it(`keeps views under ${VIEWS_BUDGET} instantiations`, () => {
    const without = check(base);
    const withViews = check(views);
    expect(without.errors).toEqual([]);
    expect(withViews.errors).toEqual([]);
    expect(withViews.instantiations - without.instantiations).toBeLessThan(VIEWS_BUDGET);
  }, 120_000);
});
