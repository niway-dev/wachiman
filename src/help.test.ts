import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_COMMANDS, COMMANDS, commandHelp, helpFor, rootHelp } from "./help";

const cli = join(import.meta.dir, "cli.ts");
const run = (args: string[], env: Record<string, string> = {}) => {
  const out = Bun.spawnSync([process.execPath, cli, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
};

describe("root help", () => {
  test("is short, names every public command and hides the CI commands and --setup-profile", () => {
    const text = rootHelp();
    expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(33);
    for (const name of [
      "local",
      "loop",
      "ask",
      "eval",
      "history",
      "status",
      "dashboard",
      "ledger",
      "setup",
      "init",
      "doctor",
      "profile",
      "project",
      "skills",
      "lsp",
      "upgrade",
      "pr-template",
      "memory",
      "pr-state",
    ]) {
      expect(text).toContain(`  ${name} `);
    }
    for (const name of CI_COMMANDS) expect(text).not.toMatch(new RegExp(`^  ${name} `, "m"));
    expect(text).not.toContain("--setup-profile");
    expect(text).not.toContain("Guide: docs/");
  });

  test("a bold header appears only when the output is a terminal", () => {
    expect(rootHelp()).not.toContain("\x1b[");
    expect(rootHelp((text) => `<${text}>`)).toContain("<Review>");
  });
});

describe("a page per command", () => {
  test("every command has usage, exit codes, examples and a docs link", () => {
    for (const name of COMMANDS) {
      const text = commandHelp([name])!;
      expect(text).toContain("Usage\n  wachiman ");
      expect(text).toContain("\nExit codes\n");
      expect(text).toContain("\nExamples\n  ");
      expect(text).toContain("\nDocs: https://github.com/niway-dev/wachiman/blob/main/docs/");
    }
  });

  test("--help, -h and help <command> give the same page for every command", () => {
    for (const name of COMMANDS) {
      const page = commandHelp([name])!;
      expect(page).toContain(`wachiman ${name}`);
      expect(helpFor([name, "--help"])).toEqual({ text: page });
      expect(helpFor([name, "-h"])).toEqual({ text: page });
      expect(helpFor(["help", name])).toEqual({ text: page });
    }
  });

  test("local --help and init --help document --prompt and --prompt-runs, with the two roles told apart", () => {
    for (const name of ["local", "init"]) {
      const text = commandHelp([name])!;
      expect(text).toMatch(/--prompt <file>\s/);
      expect(text).toMatch(/--prompt-runs (beside\|instead|instead\|beside)\s/);
      expect(text).toContain("beside");
      expect(text).toContain("instead");
    }
  });

  test("local --help says Actions reads the prompt from the base commit and gives a prompt example", () => {
    const text = commandHelp(["local"])!;
    expect(text.replace(/\s+/g, " ")).toContain("base commit");
    expect(text).toContain("wachiman local --prompt ./my-prompt.md --prompt-runs instead");
  });

  test("init --help says --prompt is recorded in .wachiman.yml, needs --project-kind, and gives an example", () => {
    const text = commandHelp(["init"])!.replace(/\s+/g, " ");
    expect(text).toContain(".wachiman.yml");
    expect(text).toContain("--project-kind");
    expect(text).toContain("base commit");
    expect(text).toContain("wachiman init --mode local --project-kind single --prompt ./my-prompt.md --prompt-runs instead");
  });

  test("setup --help says it may download ripgrep from github.com", () => {
    const text = commandHelp(["setup"]);
    expect(text).toContain("ripgrep");
    expect(text).toContain("github.com");
  });

  test("--help exits 0 on stdout alone, with an empty environment and a Wachiman home that does not exist", () => {
    const home = join(mkdtempSync(join(tmpdir(), "help-home-")), "missing");
    for (const name of ["local", "ask", "loop", "review", "doctor", "setup", "init", "skills", "profile", "pr-template"]) {
      const out = run([name, "-h"], { WACHIMAN_HOME: home });
      expect(out.code).toBe(0);
      expect(out.stdout).toBe(commandHelp([name]));
      expect(out.stderr).toBe("");
    }
    expect(existsSync(home)).toBe(false);
  }, 30_000);

  test("help returns before the arguments are checked: a missing directory does not matter", () => {
    expect(run(["local", "--repo-dir", "/does/not/exist", "--help"]).code).toBe(0);
    expect(run(["review", "--help"]).code).toBe(0);
  }, 30_000);

  test("nested commands have their own page", () => {
    for (const words of [
      ["profile", "create"],
      ["profile", "add"],
      ["project", "show"],
      ["skills", "install"],
      ["skills", "uninstall"],
      ["ledger", "pull"],
      ["eval", "run"],
      ["eval", "list"],
      ["eval", "delete"],
      ["memory", "check"],
      ["memory", "archive"],
      ["memory", "candidates"],
      ["memory", "add"],
      ["memory", "show"],
      ["memory", "propose"],
      ...["show", "install", "status", "check", "format", "risk", "strip"].map((sub) => ["pr-template", sub]),
    ]) {
      const page = commandHelp(words)!;
      expect(page).toContain(`Usage\n  wachiman ${words.join(" ")}`);
      expect(helpFor([...words, "--help"])).toEqual({ text: page });
      expect(helpFor(["help", ...words])).toEqual({ text: page });
    }
    expect(helpFor(["--setup-profile", "--help"])).toEqual({ text: commandHelp(["profile", "create"]) });
    const out = run(["profile", "create", "--help"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(commandHelp(["profile", "create"]));
  }, 30_000);

  test("local, ask and loop describe their flags with defaults and the variables they read", () => {
    const local = commandHelp(["local"])!;
    expect(local).toContain("--max-depth <n>");
    expect(local).toMatch(/\n\s+--prompt <file>\s+Run the repository's own review prompt/);
    expect(local).toMatch(/\n\s+--prompt-runs beside\|instead\s+The role of --prompt/);
    expect(local).toContain("Default: 250");
    expect(local).toContain("WACHIMAN_HOME");
    expect(local).toContain("ANTHROPIC_API_KEY");
    expect(local).toMatch(/\n\s+130\s+Interrupted/);
    expect(commandHelp(["loop"])).toMatch(/\n\s+10\s+Findings are still open/);
    expect(commandHelp(["ask"])).toContain("[question…]");
  });
});

describe("help ci", () => {
  test("lists the four CI commands, the GitHub variables and the exit codes", () => {
    const out = run(["help", "ci"]);
    expect(out.code).toBe(0);
    for (const name of CI_COMMANDS) expect(out.stdout).toContain(`wachiman ${name} `);
    for (const variable of ["GH_TOKEN", "GITHUB_REPOSITORY", "REQUEST", "WACHIMAN_COMMENT_AUTHOR"]) expect(out.stdout).toContain(variable);
    expect(out.stdout).toContain("\nExit codes\n");
  });
});

describe("usage errors", () => {
  test("print one error line and where to look, and exit 2", () => {
    const flag = run(["local", "--bogus"]);
    expect(flag.code).toBe(2);
    expect(flag.stderr.trimEnd().split("\n")).toEqual(["wachiman: Unknown option --bogus for local.", "Run 'wachiman local --help'."]);
    const unknown = run(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("Run 'wachiman --help'.");
    expect(run(["help", "frobnicate"]).code).toBe(2);
    expect(run(["frobnicate", "--help"]).code).toBe(2);
  }, 30_000);

  test("-h and --help are not a help request where they are text or a value", () => {
    expect(helpFor(["ask", "what", "does", "--help", "do"])).toBeUndefined();
    expect(helpFor(["history", "--verdict", "3f9a1c", "wrong", "--reason", "-h"])).toBeUndefined();
    expect(helpFor(["local", "--", "--help"])).toBeUndefined();
    expect(helpFor(["ask", "--help"])).toBeDefined();
    expect(helpFor(["ask", "-h", "anything"])).toBeDefined();
  });

  test("helpFor ignores arguments that are not a help request", () => {
    expect(helpFor(["local", "--base", "main"])).toBeUndefined();
    expect(helpFor(["--version"])).toBeUndefined();
  });
});

describe("pr-template", () => {
  test("its page links the guide and every subcommand has its own", () => {
    const page = commandHelp(["pr-template"])!;
    expect(page).toContain("Docs: https://github.com/niway-dev/wachiman/blob/main/docs/pr-template.md");
    for (const sub of ["show", "install", "status", "check", "format", "risk", "strip"]) {
      expect(page).toMatch(new RegExp(`\\n  ${sub} `));
      expect(commandHelp(["pr-template", sub])).toContain("pr-template.md");
    }
  });

  test("init's page names the template flags", () => {
    expect(commandHelp(["init"])).toContain("--pr-template");
    expect(commandHelp(["init"])).toContain("--no-pr-template");
  });

  test("an unknown subcommand exits 2 and points at the command's page; --help exits 0", () => {
    const bad = run(["pr-template", "frobnicate"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("Unknown pr-template subcommand");
    expect(bad.stderr).toContain("Run 'wachiman pr-template --help'.");
    const help = run(["pr-template", "check", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toBe(commandHelp(["pr-template", "check"]));
    expect(run(["pr-template"]).stdout).toBe(commandHelp(["pr-template"]));
  }, 30_000);
});

describe("DO_NOT_TRACK", () => {
  test("is listed in the environment of init and upgrade", () => {
    for (const name of ["init", "upgrade"]) expect(commandHelp([name])).toContain("DO_NOT_TRACK");
  });
});
