import { describe, expect, it } from "vitest";
import { findCodeHygieneFindings, scanCodeHygiene } from "../check-code-hygiene.ts";

describe("check-code-hygiene", () => {
  it("flags divider comments and stale eslint-disable directives in comments", () => {
    const source = [
      "// Normal comment",
      "// -------- Section A --------",
      "// ==== Section B ====",
      "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
      "/* eslint-disable no-console */",
      "// biome-ignore lint/suspicious/noConsole: central sink",
    ].join("\n");

    expect(findCodeHygieneFindings("packages/core/src/example.ts", source)).toEqual([
      {
        file: "packages/core/src/example.ts",
        line: 2,
        rule: "divider-comment",
        snippet: "// -------- Section A --------",
      },
      {
        file: "packages/core/src/example.ts",
        line: 3,
        rule: "divider-comment",
        snippet: "// ==== Section B ====",
      },
      {
        file: "packages/core/src/example.ts",
        line: 4,
        rule: "eslint-disable",
        snippet: "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
      },
      {
        file: "packages/core/src/example.ts",
        line: 5,
        rule: "eslint-disable",
        snippet: "/* eslint-disable no-console */",
      },
    ]);
  });

  it("ignores divider and eslint-disable text inside string and template literals", () => {
    const source = [
      'const a = "// eslint-disable-next-line foo";',
      'const b = "/* eslint-disable no-console */";',
      "const c = '// -------- not a comment --------';",
      "const d = `\n// ---- template ----\n// eslint-disable\n`;",
      "export const all = [a, b, c, d];",
    ].join("\n");

    expect(findCodeHygieneFindings("packages/core/src/fixture.ts", source)).toEqual([]);
  });

  it("handles interpolated template literals, regex literals, and empty blocks accurately", () => {
    const afterTemplate = `const s = \`a \${x} b\`; // eslint-disable-next-line\n`;
    expect(findCodeHygieneFindings("packages/core/src/tpl.ts", afterTemplate)).toEqual([
      {
        file: "packages/core/src/tpl.ts",
        line: 1,
        rule: "eslint-disable",
        snippet: "// eslint-disable-next-line",
      },
    ]);

    const insideTemplateTail = `const s = \`a \${x}\n// --------\n\`;\n`;
    expect(findCodeHygieneFindings("packages/core/src/tpl-tail.ts", insideTemplateTail)).toEqual(
      [],
    );

    const afterRegex = "const re = /a\\/\\//;\n// --------\n";
    expect(findCodeHygieneFindings("packages/core/src/regex.ts", afterRegex)).toEqual([
      {
        file: "packages/core/src/regex.ts",
        line: 2,
        rule: "divider-comment",
        snippet: "// --------",
      },
    ]);

    const insideEmptyBlock = "function f() { /* eslint-disable */ }\n";
    expect(findCodeHygieneFindings("packages/core/src/empty.ts", insideEmptyBlock)).toEqual([
      {
        file: "packages/core/src/empty.ts",
        line: 1,
        rule: "eslint-disable",
        snippet: "/* eslint-disable */",
      },
    ]);

    const jsxCase = "const el = <div>// eslint-disable\n{/* eslint-disable */}\n</div>;\n";
    expect(findCodeHygieneFindings("packages/core/src/view.tsx", jsxCase)).toEqual([
      {
        file: "packages/core/src/view.tsx",
        line: 2,
        rule: "eslint-disable",
        snippet: "/* eslint-disable */",
      },
    ]);

    const jsxAfterExpr =
      "const a = <div>{foo}// eslint-disable</div>;\nconst b = <div><br />// eslint-disable</div>;\n";
    expect(findCodeHygieneFindings("packages/core/src/view2.tsx", jsxAfterExpr)).toEqual([]);
  });

  it("passes on the current repository", () => {
    expect(scanCodeHygiene()).toEqual([]);
  }, 60_000);
});
