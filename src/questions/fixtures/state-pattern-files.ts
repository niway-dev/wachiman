import type { ReviewFile } from "../../engine";

/** One batch whose lines show every pattern of the questions behind `WACHIMAN_EXP_STATE_QUESTIONS`. */
const file = (filename: string, patch: string): ReviewFile => ({
  filename,
  additions: patch.split("\n").filter((l) => l.startsWith("+")).length,
  deletions: patch.split("\n").filter((l) => l.startsWith("-")).length,
  patch,
});

export const STATE_PATTERN_FILES: ReviewFile[] = [
  file(
    "src/jobs/sync.ts",
    "@@ -10,3 +10,9 @@\n x\n+export async function syncJob(id: string) {\n+  this.status = \"running\";\n+  const controller = new AbortController();\n+  const rows = await fetchRows(id, controller.signal);\n+  await db.jobs.update({ id, rows });\n+}",
  ),
  file(
    "src/api/users.ts",
    "@@ -1,3 +1,4 @@\n x\n-export function listUsers(team: string) {\n+export function listUsers(team: string, includeArchived: boolean) {\n+router.delete(\"/users/:id\", removeUser);",
  ),
  file(
    "src/ui/Panel.tsx",
    "@@ -5,2 +5,8 @@\n x\n+export function Panel({ userId }: Props) {\n+  useEffect(() => {\n+    load(userId);\n+  }, []);\n+  const label = userId ? \"user\" : \"user\";\n+}",
  ),
];
