import type { DataPathQuestion } from "./types";

/**
 * Trigger rule. The question applies to a batch only when ALL of these hold for one file:
 *
 * 1. The file is source code and not a test, a declaration file, generated code or a story: tests
 *    set up caches and stores on purpose. Two language families are known:
 *    - ts, tsx, js, jsx, mjs, cjs, mts, cts, py;
 *    - go (skipped: `_test.go`, `.pb.go`, `_gen.go`, `_mock.go`, `mock_*.go`, anything under `vendor/`,
 *      and a file whose added lines carry a `// Code generated ... DO NOT EDIT.` header).
 * 2. The added lines contain a suspension point (outside a comment line), the place where another
 *    call can run in between:
 *    - ts, js, py: `await`;
 *    - go: `go func` or `go x.y(`, a channel send or receive (`<-`), `select {`, `.Lock()`,
 *      `.Unlock()` and `.Wait()` (and the `R` forms), `.Go(func`, `sync.WaitGroup`, `sync.Mutex`,
 *      `sync.RWMutex`, `sync.Cond`, `time.Sleep`, `time.After`, `time.AfterFunc`, `time.NewTimer`,
 *      `time.NewTicker`.
 * 3. The added lines also write shared state that outlives one call:
 *    - a field of the instance: `this.reads.set(...)`, `this.key.activeId = id`, `this.cache = {...}`
 *      (a plain constructor injection such as `this.deps = deps` or `this.x = new Map()` does not count);
 *    - a store-like name mutated by call or index: `cache.set(...)`, `registry.delete(...)`,
 *      `workspaceGate().rebind(...)`, `pendingByKey[key] = ...`;
 *    - a file or persistent write: `writeFile`, `appendFile`, `rename`, `unlink`, `Bun.write`,
 *      `writeSomething(...)`, `persist(...)`, `write_text`;
 *    - go, a field or map entry of the method receiver: `s.field = v`, `s.m[key] = v`,
 *      `delete(s.m, k)`; the receiver is the name in an added `func (s *T)` line, or a name of one
 *      or two letters. A short name declared in the added lines (`cfg := ...`) or taken as a
 *      parameter of a function or closure (`func(p T)`) is a local, never shared, unless it is also
 *      a receiver. Also a store-like call (`m.cache.Delete(...)`), `sync.Map`/`atomic.Value`
 *      writes (`.Store(`, `.LoadOrStore(`, `.Swap(`, `.CompareAndSwap(`), `os.`/`ioutil.` writes
 *      (`WriteFile`, `Rename`, `Remove`, `RemoveAll`, `Truncate`, `Chmod`), `save...(`/`persist...(`
 *      and `.write...(` calls, and state-changing helpers: a mutating verb plus `Locked(`
 *      (`storeBootsLocked(`, not `getLocked(`), `.store...(`, `.record...(`, `.forget...(`.
 *
 * Known limits, accepted because the question is a prompt nudge and a miss costs one skipped
 * question: the Go receiver is only seen when its `func (s *T)` line is among the added lines, so a
 * hunk from the middle of a method misses receivers of three or more letters; a plain function that
 * takes the shared object as a parameter is treated as local; a `.WriteXxx(` call counts only on a
 * field access (`s.out.WriteString(`) or a receiver, never on a bare local.
 *
 * What keeps it narrow: a React component that awaits `fetch` and calls `setState` or `setData`
 * has no store-like write; a pure async helper only assigns local variables; a Go function that
 * fills a struct it just declared, or that locks around a local, has no receiver write; CSS,
 * markdown and JSON files are rejected by the extension. The order of the suspension and the
 * write is not checked, because both "read, await, write back" and "write, await, roll back" are
 * exposed.
 */
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx|py)$/i;
const GO_FILE = /\.go$/i;
const SKIPPED_FILE =
  /(?:_gen\.go$|_mock\.go$|(?:^|\/)mock_[^/]*\.go$|(?:^|\/)vendor\/|\.d\.ts$|\.(?:test|spec|stories)\.[a-z]+$|_test\.go$|\.pb\.go$|(?:^|\/)(?:__tests__|__mocks__|tests?)\/)/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#)/;
const AWAIT = /\bawait\b/;

const STORE_WORD = "(?:cache|store|registry|gate|map|queue|pending|inflight|memo|reads|sessions|tokens)";
// cache.set(...), workspaceGate().rebind(...), store.delete(...); in Go also m.cache.Delete(...)
const STORE_CALL = new RegExp(
  `\\b[\\w$]*${STORE_WORD}[\\w$]*(?:\\(\\))?\\s*\\.(?:set|delete|clear|add|push|splice|update|commit|rebind|remove|reset)\\(`,
  "i",
);
const SHARED_WRITES: RegExp[] = [
  // this.reads.set(...), this.items.push(...), this.machine.update(...)
  /\bthis\.[\w$]+(?:\.[\w$]+)*\.(?:set|delete|clear|add|push|unshift|splice|pop|shift|update|commit|rebind)\(/,
  // this.key.activeId = id, this.cache[id] = x, this.total += n
  /\bthis\.[\w$]+(?:\.[\w$]+|\[[^\]\n]+\])+\s*(?:[-+*|&?]{0,2}=)(?![=>])/,
  // this.cache = {}, this.last = compute(); not this.deps = deps, not this.x = new Map()
  /\bthis\.[\w$]+\s*(?:[-+*|&?]{0,2}=)(?![=>])\s*(?!new\b)(?![\w$]+\s*;?\s*$)\S/,
  STORE_CALL,
  // pendingByKey[key] = ..., cache[id] = ...
  new RegExp(`\\b[\\w$]*${STORE_WORD}[\\w$]*\\[[^\\]\\n]+\\]\\s*(?:[-+*|&?]{0,2}=)(?![=>])`, "i"),
  // files and persistent writes
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|unlinkSync|copyFile|truncate|outputFile|writeJson|persist\w*|write_text|write_bytes)\s*\(/,
  /\bBun\.write\s*\(/,
  /\bwrite[A-Z][\w$]*\s*\(/,
];

const GO_SUSPENSIONS: RegExp[] = [
  /\bgo\s+(?:func\b|[\w.]+\()/,
  /<-/,
  /\bselect\s*\{/,
  /\.(?:R?Lock|R?Unlock|Wait)\(\)/,
  /\bsync\.(?:WaitGroup|Mutex|RWMutex|Cond)\b/,
  /\btime\.(?:Sleep|After|AfterFunc|NewTimer|NewTicker)\(/,
  /\.Go\(\s*func\b/,
];

// s.field = v, s.m[key] = v, s.total += n, s.a.b = v; the operators <=, >=, != and == are not writes.
const GO_FIELD_WRITE = /\b([A-Za-z_]\w*)\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^\]\n]+\])*\s*(?:[-+*/|&^%]|<<|>>)?=(?!=)/g;
const GO_DELETE = /\bdelete\(\s*([A-Za-z_]\w*)\.[A-Za-z_]\w*/g;
const GO_OTHER_WRITES: RegExp[] = [
  STORE_CALL,
  // sync.Map and atomic.Value
  /\.(?:Store|LoadOrStore|LoadAndDelete|Swap|CompareAndSwap)\(/,
  /\b(?:os|ioutil)\.(?:WriteFile|Rename|Remove|RemoveAll|Truncate|Chmod)\(/,
  /\b(?:[sS]ave|[pP]ersist)\w*\(/,
  // helpers that change state their caller shares: storeBootsLocked(...), s.recordBoots(...), s.forgetStopped(...)
  // a read-only helper such as getLocked( or lookupLocked( does not count
  /\b(?:[sS]tore|[sS]et|[aA]dd|[rR]emove|[dD]elete|[rR]ecord|[fF]orget|[uU]pdate|[pP]ut|[cC]lear|[rR]eset|[wW]rite|[sS]ave|[pP]ersist|[iI]nsert|[dD]rop|[mM]ark|[rR]egister|[uU]nregister|[eE]vict|[bB]ump)\w*Locked\(/,
  /\.(?:[sS]tore|[rR]ecord|[fF]orget)[A-Z]\w*\(/,
];
// A method has a name after the receiver; `func(p *T) {` is a closure whose p is a parameter.
// s.out.WriteString(...), w.cache.WriteTo(...); the base and the chain are checked in goHasSharedWrite.
const GO_WRITE_CALL = /\b([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)\.[wW]rite[A-Z]\w*\(/g;
const GO_GENERATED = /^\s*\/\/\s*Code generated .*DO NOT EDIT\.?\s*$/;
const GO_RECEIVER = /\bfunc\s*\(\s*([A-Za-z_]\w*)\s+\*?[\w.]+(?:\[[^\]]*\])?\s*\)(?=\s*[A-Za-z_]\w*\s*[[(])/;
// Parameters of `func name(a, b T)` and of a closure `func(p T)`, after the receiver is removed.
const GO_FUNC_PARAMS = /\bfunc\b\s*[\w$]*\s*(?:\[[^\]]*\])?\(([^()]*)\)/g;
const GO_LOCAL_DECLARATION = /\b([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:=|\bvar\s+([A-Za-z_]\w*)/g;

function goHasSharedWrite(code: string[]): boolean {
  const receivers = new Set<string>();
  const locals = new Set<string>();
  const params = new Set<string>();
  for (const line of code) {
    const receiver = GO_RECEIVER.exec(line);
    if (receiver) receivers.add(receiver[1]);
    for (const m of line.replace(GO_RECEIVER, "func ").matchAll(GO_FUNC_PARAMS)) {
      const parts = m[1].split(",").map((part) => part.trim());
      // `a, b T` names both; a list of bare types (`int, string`) has no spaced part and names none.
      if (!parts.some((part) => /\s/.test(part))) continue;
      for (const part of parts) {
        const name = /^([A-Za-z_]\w*)(?:\s|$)/.exec(part);
        if (name) params.add(name[1]);
      }
    }
    for (const m of line.matchAll(GO_LOCAL_DECLARATION)) {
      for (const name of (m[1] ?? m[2]).split(",")) locals.add(name.trim());
    }
  }
  // A detected receiver wins over a same-named local of another function (a constructor's `p := &T{}`).
  const sharedBase = (base: string) => receivers.has(base) || (!locals.has(base) && !params.has(base) && /^[A-Za-z]{1,2}$/.test(base));
  for (const line of code) {
    for (const m of line.matchAll(GO_FIELD_WRITE)) if (sharedBase(m[1])) return true;
    for (const m of line.matchAll(GO_DELETE)) if (sharedBase(m[1])) return true;
    for (const m of line.matchAll(GO_WRITE_CALL)) {
      if (receivers.has(m[1]) || (m[2] !== "" && !locals.has(m[1]) && !params.has(m[1]))) return true;
    }
    if (GO_OTHER_WRITES.some((write) => write.test(line))) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "overlapping-calls",
  title: "Two calls in flight at once",
  text: `For each function here that reads shared state (map, file, field), then awaits, unlocks or starts a
goroutine, and writes it back, run two overlapping calls on one key. Does B's write drop A's change, or an
older read land after a newer write? Does one lock cover every writer? Also: a value read before a lock and
used after it; a check and its record in separate critical sections; an in-flight entry removed when it
settles (does cleanup delete only its own entry; does every reader look it up before any other await?); a
continuation after an await or retry acting after the user moved on; an in-progress flag that returns early,
losing the event instead of deferring it.`,
  applies(addedLines, filename) {
    if (SKIPPED_FILE.test(filename)) return false;
    if (GO_FILE.test(filename) && addedLines.some((line) => GO_GENERATED.test(line))) return false;
    const script = SCRIPT_FILE.test(filename);
    if (!script && !GO_FILE.test(filename)) return false;
    const code = addedLines.filter((line) => !COMMENT_LINE.test(line));
    if (script) {
      if (!code.some((line) => AWAIT.test(line))) return false;
      return code.some((line) => SHARED_WRITES.some((write) => write.test(line)));
    }
    if (!code.some((line) => GO_SUSPENSIONS.some((s) => s.test(line)))) return false;
    return goHasSharedWrite(code);
  },
};
