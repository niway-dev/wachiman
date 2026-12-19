/**
 * Files of the kinds a data-path question must not fire on: a UI, its styles, documentation and CI. Each entry is
 * the added lines of one file, written the way such files read (state hooks, lists rendered with `map`, a login
 * form, a README that talks about tokens and loops, a workflow that loops over files and uses secrets). The
 * firing test asserts that each question fires on fewer than 20% of them (docs/features/review-questions.md).
 */
export interface CorpusFile {
  filename: string;
  added: string[];
}

export const UI: CorpusFile[] = [
  {
    filename: "web/src/components/UserList.tsx",
    added: [
      "export function UserList({ users }: { users: User[] }) {",
      "  const [query, setQuery] = useState('');",
      "  const shown = users.filter((u) => u.name.includes(query));",
      "  return (",
      "    <ul>",
      "      {shown.map((u) => (",
      "        <li key={u.id}>{u.name}</li>",
      "      ))}",
      "    </ul>",
      "  );",
      "}",
    ],
  },
  {
    filename: "web/src/components/LoginForm.tsx",
    added: [
      "export function LoginForm({ onSubmit }: Props) {",
      "  const [token, setToken] = useState('');",
      "  const [error, setError] = useState<string | null>(null);",
      "  const submit = async () => {",
      "    try {",
      "      await onSubmit(token);",
      "    } catch (e) {",
      "      setError(String(e));",
      "    }",
      "  };",
      "  return <form onSubmit={submit}><input value={token} onChange={(e) => setToken(e.target.value)} /></form>;",
      "}",
    ],
  },
  {
    filename: "web/src/hooks/useProfile.ts",
    added: [
      "export function useProfile(id: string) {",
      "  const [data, setData] = useState<Profile | null>(null);",
      "  useEffect(() => {",
      "    let live = true;",
      "    fetch(`/api/profile/${id}`)",
      "      .then((r) => r.json())",
      "      .then((p) => live && setData(p));",
      "    return () => {",
      "      live = false;",
      "    };",
      "  }, [id]);",
      "  return data;",
      "}",
    ],
  },
  {
    filename: "web/src/components/Table.tsx",
    added: [
      "export function Table({ rows, columns }: TableProps) {",
      "  return (",
      "    <table>",
      "      <thead><tr>{columns.map((c) => <th key={c.key}>{c.title}</th>)}</tr></thead>",
      "      <tbody>",
      "        {rows.map((row) => (",
      "          <tr key={row.id}>{columns.map((c) => <td key={c.key}>{row[c.key]}</td>)}</tr>",
      "        ))}",
      "      </tbody>",
      "    </table>",
      "  );",
      "}",
    ],
  },
  {
    filename: "web/src/components/ThemeToggle.tsx",
    added: [
      "export function ThemeToggle() {",
      "  const [theme, setTheme] = useState(() => localStorage.getItem('theme') ?? 'light');",
      "  useEffect(() => {",
      "    localStorage.setItem('theme', theme);",
      "    document.documentElement.dataset.theme = theme;",
      "  }, [theme]);",
      "  return <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme}</button>;",
      "}",
    ],
  },
  {
    filename: "web/src/components/Debug.tsx",
    added: [
      "export function Debug({ state }: { state: unknown }) {",
      "  console.log('render', state);",
      "  return <pre>{JSON.stringify(state, null, 2)}</pre>;",
      "}",
    ],
  },
  {
    filename: "web/src/pages/Settings.vue",
    added: [
      "<script setup lang='ts'>",
      "const props = defineProps<{ items: Item[] }>();",
      "const visible = computed(() => props.items.filter((i) => !i.hidden).map((i) => i.label));",
      "</script>",
      "<template><ul><li v-for='label in visible' :key='label'>{{ label }}</li></ul></template>",
    ],
  },
  {
    filename: "web/src/components/Pagination.tsx",
    added: [
      "export function Pagination({ page, pages, onPage }: Props) {",
      "  const numbers = Array.from({ length: pages }, (_, i) => i + 1);",
      "  return <nav>{numbers.map((n) => <button key={n} disabled={n === page} onClick={() => onPage(n)}>{n}</button>)}</nav>;",
      "}",
    ],
  },
  {
    filename: "web/src/store/session.ts",
    added: [
      "export const useSession = create<SessionState>((set) => ({",
      "  token: null,",
      "  setToken: (token) => set({ token }),",
      "  clear: () => set({ token: null }),",
      "}));",
    ],
  },
  {
    filename: "web/src/styles/app.css",
    added: [
      ".row:hover { background: var(--hover); }",
      ".token { color: var(--token-color); }",
      ".session-banner { display: none; }",
      "@media (max-width: 600px) { .row { display: block; } }",
    ],
  },
  {
    filename: "web/src/styles/tokens.scss",
    added: ["$token-gap: 8px;", "@each $name, $value in $palette {", "  .bg-#{$name} { background: $value; }", "}"],
  },
  {
    filename: "web/src/components/Avatar.stories.tsx",
    added: ["export const Default = { args: { user: { id: 1, name: 'Ada' }, token: 'demo' } };"],
  },
  {
    filename: "web/src/components/UserList.test.tsx",
    added: ["test('lists users', async () => {", "  for (const u of users) await screen.findByText(u.name);", "});"],
  },
  {
    filename: "web/src/utils/format.ts",
    added: [
      "export function formatAll(values: number[]): string[] {",
      "  const out: string[] = [];",
      "  for (const v of values) out.push(v.toFixed(2));",
      "  return out;",
      "}",
    ],
  },
];

export const DOCS: CorpusFile[] = [
  {
    filename: "README.md",
    added: [
      "## Authentication",
      "Pass the API token in the `Authorization` header. If the verifier is missing the request is rejected.",
      "The refresh token is stored in a file under `~/.config`; delete it to log out.",
    ],
  },
  {
    filename: "docs/auth.md",
    added: [
      "Sessions expire after 30 minutes. `req.body.userId` is never trusted: the id comes from the session.",
      "```ts",
      "if (verifier) await checkPkce(challenge, verifier);",
      "```",
    ],
  },
  {
    filename: "docs/performance.md",
    added: [
      "Do not query the database in a loop: batch the ids.",
      "```ts",
      "for (const id of ids) {",
      "  await db.query('select 1');",
      "}",
      "```",
      "Do not call `logger.debug(JSON.stringify(x))` on a hot path.",
    ],
  },
  { filename: "CHANGELOG.md", added: ["- Fix the token refresh loop.", "- Remove the debug log of every item."] },
  {
    filename: "docs/adr/0004-sessions.md",
    added: ["We store the session id in a cookie and the secret on the server.", "Each request loads the session once, not per item."],
  },
  { filename: "docs/api.rst", added: ["Each item is returned with its owner.", "The `role` and `tenant` fields are read-only."] },
  { filename: "CONTRIBUTING.txt", added: ["Run the tests in a loop until they pass.", "Never commit a token."] },
  {
    filename: "docs/guide/getting-started.mdx",
    added: ["<Callout>Set `API_TOKEN` in your environment, then run `bun start`.</Callout>"],
  },
  { filename: "docs/security.md", added: ["Report vulnerabilities privately.", "We rotate credentials every 90 days."] },
  { filename: "docs/config.yml", added: ["auth:", "  required: false", "debug: true"] },
];

export const CI: CorpusFile[] = [
  {
    filename: ".github/workflows/ci.yml",
    added: [
      "jobs:",
      "  test:",
      "    steps:",
      "      - run: for f in $(ls tests); do bun test tests/$f; done",
      "        env:",
      "          API_TOKEN: ${{ secrets.API_TOKEN }}",
    ],
  },
  {
    filename: ".github/workflows/release.yml",
    added: ["      - run: npm publish", "        env:", "          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}"],
  },
  {
    filename: ".github/workflows/deploy.yml",
    added: ["      - run: |", "          for env in staging prod; do", "            ./deploy.sh $env", "          done"],
  },
  {
    filename: "scripts/release.sh",
    added: ["for pkg in packages/*; do", "  (cd $pkg && npm publish --token \"$NPM_TOKEN\")", "done"],
  },
  { filename: "Dockerfile", added: ["ARG TOKEN", "RUN for f in a b c; do echo $f; done"] },
  { filename: "docker-compose.yml", added: ["    environment:", "      - SESSION_SECRET=${SESSION_SECRET}", "      - DEBUG=true"] },
  { filename: ".gitlab-ci.yml", added: ["  script:", "    - for f in *.txt; do cat $f; done"] },
  { filename: "Makefile", added: ["publish:", "\tfor p in $(PKGS); do npm publish $$p; done"] },
  { filename: "package.json", added: ['  "scripts": { "verify": "tsc", "check": "bun test" },'] },
  { filename: "tsconfig.json", added: ['  "compilerOptions": { "strict": true }'] },
];
