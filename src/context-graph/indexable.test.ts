import { describe, expect, test } from "bun:test";
import { indexableFiles } from "./indexable.ts";

describe("indexableFiles", () => {
  test("drops dependency, build and vendored directories at any depth", () => {
    const files = [
      "src/a.ts",
      "node_modules/x/index.js",
      "web/node_modules/y/index.js",
      "vendor/z/z.go",
      "src/vendor/tree-sitter/t.ts",
      "dist/out.js",
      "pkg/build/gen.go",
      "third_party/lib/l.c",
      ".git/hooks/h.js",
      "docs/builder.ts",
    ];
    expect(indexableFiles(files, [])).toEqual(["src/a.ts", "docs/builder.ts"]);
  });

  test("drops generated and minified files, and declaration files, unless the change touches them", () => {
    const files = ["api/x.pb.go", "api/y_generated.go", "api/z.gen.go", "web/app.min.js", "types/a.d.ts", "types/b.d.ts", "api/real.go"];
    expect(indexableFiles(files, [])).toEqual(["api/real.go"]);
    expect(indexableFiles(files, ["types/b.d.ts", "api/x.pb.go"])).toEqual(["api/x.pb.go", "types/b.d.ts", "api/real.go"]);
  });

  test("keeps a changed file even under an excluded directory", () => {
    expect(indexableFiles(["vendor/a.go", "vendor/b.go"], ["vendor/a.go"])).toEqual(["vendor/a.go"]);
  });
});
