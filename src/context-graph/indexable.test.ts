import { describe, expect, test } from "bun:test";
import { indexableFiles, isGeneratedFile } from "./indexable.ts";

describe("indexableFiles", () => {
  test("drops dependency and vendored directories at any depth, and build output at the root", () => {
    const files = [
      "src/a.ts",
      "node_modules/x/index.js",
      "web/node_modules/y/index.js",
      "vendor/z/z.go",
      "src/vendor/tree-sitter/t.ts",
      "dist/out.js",
      "build/out.js",
      "third_party/lib/l.c",
      ".git/hooks/h.js",
      "docs/builder.ts",
    ];
    expect(indexableFiles(files, [])).toEqual(["src/a.ts", "docs/builder.ts"]);
  });

  test("keeps a source directory called build or dist below the root", () => {
    const files = ["internal/build/plan.go", "src/dist/pack.ts", "web/build/index.ts", "build/gen.go", "dist/out.js"];
    expect(indexableFiles(files, [])).toEqual(["internal/build/plan.go", "src/dist/pack.ts", "web/build/index.ts"]);
  });

  test("drops *.sql.go generated files unless changed", () => {
    expect(isGeneratedFile("a/b/foo.sql.go")).toBe(true);
    expect(isGeneratedFile("a/b/foo.go")).toBe(false);
    const files = ["db/queries.sql.go", "db/store.go"];
    expect(indexableFiles(files, [])).toEqual(["db/store.go"]);
    expect(indexableFiles(files, ["db/queries.sql.go"])).toEqual(["db/queries.sql.go", "db/store.go"]);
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
