"""Exports the benchmark's exact-commit held-out findings, with the file contents it cached, for
`scripts/ranker-agreement.ts`. Makes no network call and no Jev call. Writes JSON outside the repository.

  python3 -I scripts/ranker-agreement-export.py <benchmarks-checkout>/2026-12-04-jev-router/noise-filter <out.json>

It joins `~/.cache/jev-noise-filter/heldout-states.json` (the states the benchmark sent, with the source of the
code: exact reviewed commit, the pull request head, or missing) to the findings the benchmark loaded
(`martian/analysis/2026-11-11-scorer/scripts/data.py`, which gives path, line, title and body) and to the cached
file contents (`heldout-src/`, keyed the way `heldout/prepare.py` keys them). Only `exact` findings are kept.
"""
import hashlib, json, os, sys

nf = os.path.abspath(sys.argv[1])
out_path = sys.argv[2]
sys.path.insert(0, os.path.join(nf, '..', '..', 'martian', 'analysis', '2026-11-11-scorer', 'scripts'))
import data  # noqa: E402

ROOT = os.path.expanduser('~/.cache/jev-noise-filter')
states = json.load(open(f'{ROOT}/heldout-states.json'))
items_by_run = {}
for run in sorted({o['run'] for o in states}):
    data.RUNS['x'] = run
    P = data.build('x')
    items_by_run[run] = {
        (data.pr_key(p['row']), it['i']): (u, p['row'], it) for u, p in P.items() for it in p['items']
    }

rows = []
for o in states:
    if o['source'] != 'exact':
        continue
    ans = json.load(open(f"{ROOT}/heldout-answers/{o['h']}.json"))
    if 'answers' not in ans:
        continue  # a failed benchmark call has no cached score, and is not in heldout.jsonl either
    u, row, it = items_by_run[o['run']][(o['pr'], o['id'])]
    repo = '/'.join(u.split('/')[3:5])
    pull = u.split('/')[-1]
    code = None
    if it['path']:
        key = hashlib.sha1(f"{repo}@{row['head']}:{pull}:{it['path']}".encode()).hexdigest()
        cached = json.load(open(f'{ROOT}/heldout-src/{key}.json'))
        assert cached['source'] == 'exact', (o['run'], o['pr'], o['id'])
        code = cached['text'] or None
    rows.append(dict(
        run=o['run'], pr=o['pr'], id=o['id'], severity=it['sev'], path=it['path'], line=it['line'],
        title=it['title'], body=it['body'], code=code,
        behaves=ans['answers']['behaves']['score'], importance=ans['answers']['importance']['score'],
        benchState=o['state'],
    ))
json.dump(rows, open(out_path, 'w'))
print(len(rows), 'exact-commit findings with a cached score,', sum(r['code'] is None for r in rows), 'without code')
