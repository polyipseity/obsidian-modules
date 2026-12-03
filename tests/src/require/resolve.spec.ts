/**
 * Unit tests for `src/require/resolve.ts` — paths of relative specifiers.
 */
import { describe, expect, it } from "vitest";
import { relativePaths } from "../../../src/require/resolve.js";

describe("relativePaths", () => {
  it("prefers the exact path", () => {
    expect(relativePaths("./test.ts", "!Scripts")[0]).toBe("!Scripts/test.ts");
    expect(relativePaths("../test", "!Scripts/sub")[0]).toBe("!Scripts/test");
  });

  it("tries extensions of modules", () => {
    expect(relativePaths("./test", "!Scripts")).toEqual([
      "!Scripts/test",
      "!Scripts/test.ts",
      "!Scripts/test.mts",
      "!Scripts/test.js",
      "!Scripts/test.mjs",
      "!Scripts/test.ts.md",
      "!Scripts/test.mts.md",
      "!Scripts/test.js.md",
      "!Scripts/test.mjs.md",
    ]);
  });

  it("maps a JavaScript extension to a TypeScript file", () => {
    expect(relativePaths("./test.js", "")[1]).toBe("test.ts");
    expect(relativePaths("./test.mjs", "")[1]).toBe("test.mts");
  });

  it("does not guess for specifiers that are not explicitly relative", () => {
    expect(relativePaths("test", "!Scripts")).toEqual(["!Scripts/test"]);
  });
});
