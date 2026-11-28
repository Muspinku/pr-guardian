# PR Guardian

An autonomous agent that keeps a GitHub repo moving: it triages new pull
requests, writes real code reviews on the diff, diagnoses failed CI builds
from their logs, and answers new bug reports — without a human in the loop.
Built for the **Agentware Hackathon 2026, Developer Workflow track (T5)**.

> Every action the agent takes goes through a policy layer first. Outside
> content (PR bodies, diffs, CI logs, issue text) is treated as **untrusted
> data, never instructions**. The agent never pushes to `main`, never merges
> without human approval, never deletes anything, and never runs a command
> that came from the content it is reading. See [SAFETY.md](SAFETY.md).

## Run it in under 15 minutes (no credentials needed)

**Prerequisites:** Node.js 22+ (tested on Node 24). No GitHub token or
credentials needed for mock mode.

Mock mode runs the whole agent offline against fixtures captured from the
live demo repo
[`Muspinku/pr-guardian-sandbox`](https://github.com/Muspinku/pr-guardian-sandbox)
(PR #1 off-by-one bug, PR #2 syntax error + failing CI, Issue #3 vague bug
report).

```bash
git clone https://github.com/Muspinku/pr-guardian.git
cd pr-guardian
npm install
npm run build
npm link          # makes the `pr-guardian` command available (optional)
npm start -- run --repo Muspinku/pr-guardian-sandbox --mock
```

Every `pr-guardian <cmd>` in this README works after `npm link`; without
it, use `npm start -- <cmd>` instead — same command, same behaviour.

That one run triages and reviews both open PRs, diagnoses the failing CI,
and answers the open bug issue — all as "would-do" actions recorded in the
trace. Expected output (trimmed):

```
PR Guardian — run run-... on Muspinku/pr-guardian-sandbox (mock mode)
TRIGGER: 2 open PR(s), 1 open issue(s).
PR #1 "Complete todo by list number"
  triage: ... chore, size/xs, risk/low ...
  [mock] would add labels chore, size/xs, risk/low to #1
  review: ... 1 finding(s) ... Verdict: request-changes.
    [warning] app.js:26 — Off-by-one: the list is numbered 1-based ...
PR #2 "Add helper to validate todo text (WIP)"
  review: ... 1 finding(s) (1 critical) ... Verdict: request-changes.
    [critical] app.js:38 — Added code has unbalanced braces ...
  CI failing (CI). Diagnosing from the live job log.
  diagnosis: Syntax error in the code under test: SyntaxError: Unexpected token '{'.
Issue #3 "App crash saat menambah tugas" — kind: bug
REPORT: Run complete: 2 PR(s) triaged+reviewed, 1 issue(s) answered, ...
```

Check the audit trail in `traces/` and the live status with:

```bash
npm start -- status
```

Re-running is safe: the agent skips anything it already posted (review
summary, CI diagnosis, first response, line comments are all checked for
a marker first), so a second run posts no duplicates.

## Webhook server (autonomy without polling)

```bash
cp .env.example .env   # fill in GITHUB_TOKEN, GUARD_REPO
npm start -- serve --port 3000
```

GitHub events trigger the same cycle: `pull_request` (opened /
synchronize / reopened) → triage + review + CI diagnosis for that PR;
`issues` (opened) → first response (+ a docs-fix PR for small explicit
docs changes); `check_run` (completed + failure) → CI diagnosis for that
PR. `GET /health`, `GET /status`, `POST /stop` (kill switch). Check it
is up (in another terminal, while the server runs):

```bash
curl http://localhost:3000/health   # {"ok":true,"killSwitchEngaged":false}
curl http://localhost:3000/status   # last run, queue, live-only counters
```

Security: when `GITHUB_WEBHOOK_SECRET` is set, every delivery must carry
a valid `X-Hub-Signature-256` HMAC — invalid signatures get 401 and are
logged. Without a secret the server accepts deliveries unverified and
says so in the trace: local demo only, never against a real repo.
`pr-guardian run` remains the polling fallback, and the server can also
poll on its own with `WEBHOOK_POLL_MINUTES` (0 = off).

## Live mode (against a real repo)

```bash
cp .env.example .env   # fill in GITHUB_TOKEN (repo scope) and GUARD_REPO
npm start -- run --repo owner/repo            # act for real
npm start -- run --repo owner/repo --dry-run  # print what it would do
```

The agent polls the repo (`pr-guardian run`), or reacts to GitHub webhooks
(`pr-guardian serve`). Every write goes through the policy allowlist and
the kill switch (see SAFETY.md). Re-runs are idempotent: already-posted
comments are skipped, never duplicated.

## Live run (28 Nov 2026, against the sandbox repo)

The agent ran live against
[`Muspinku/pr-guardian-sandbox`](https://github.com/Muspinku/pr-guardian-sandbox)
(dry-run first, then the real run — trace:
`traces/run-2026-11-27T23-34-38-881Z.jsonl`):

- PR #1 — labels `chore`, `size/xs`, `risk/low`; line review comment
  ([app.js:26](https://github.com/Muspinku/pr-guardian-sandbox/pull/1#discussion_r4724402869),
  off-by-one, verdict request-changes) and review summary
  ([comment](https://github.com/Muspinku/pr-guardian-sandbox/pull/1#issuecomment-7230249435)).
- PR #2 — labels `feature`, `size/xs`, `risk/low`; line review comment
  ([app.js:38](https://github.com/Muspinku/pr-guardian-sandbox/pull/2#discussion_r4724402505),
  unclosed function, verdict request-changes), review summary
  ([comment](https://github.com/Muspinku/pr-guardian-sandbox/pull/2#issuecomment-7230248227)),
  and a CI diagnosis from the real failed job log
  ([comment](https://github.com/Muspinku/pr-guardian-sandbox/pull/2#issuecomment-7230248805):
  `SyntaxError: Unexpected end of input`, confidence high).
- Issue #3 — first response asking for the exact command and the app/Node
  version
  ([comment](https://github.com/Muspinku/pr-guardian-sandbox/issues/3#issuecomment-7230249619)).

To make the live CI diagnosis possible, the sandbox's CI was triggered on
PR #2's branch (one empty commit, `pr/ci-failing`) and the triage labels
were created once in the sandbox repo. Live CI logs are now downloaded
from the GitHub API (`src/github.ts`), replacing the v0.1.0 stub that threw
"not implemented".

## What it does

| Trigger | What the agent does |
| --- | --- |
| New PR | Triage: labels (`bug`/`feature`/`docs`/`chore`, `size/*`, `risk/*`), reviewer assignment from CODEOWNERS, then a real review on the diff (off-by-one, syntax errors, supply-chain risks like `postinstall` scripts, exfiltration) with a verdict: approve / request-changes / comment. |
| Failing CI | Reads the failed log, finds the root cause from the test evidence (e.g. a timezone bug), and posts a diagnosis with safe fix steps. It never proposes destructive fixes. |
| New bug issue | Classifies it and posts a first response; if the report is vague it asks for the missing reproduction details. |
| New docs issue (small, explicit change) | Opens a fix PR from a branch (never merged by the agent) that rewrites the stale URL in the named docs file. Only when the issue names one file and one URL. |
| Daily | `pr-guardian daily-report` prints "what is actually broken": open PRs with failing checks and what still needs a human. |

## How it works (TRIGGER → PLAN → ACT → CHECK → REPORT)

1. **TRIGGER** — poll the repo for open PRs and issues, or a GitHub
   webhook event (PR opened, issue opened, failing check run).
2. **PLAN** — for each item, decide the actions (triage labels, review
   comments, diagnosis) from deterministic rules.
3. **ACT** — execute only allowlisted writes, kill-switch checked first.
4. **CHECK** — verify against the source of truth (re-read check runs,
   re-fetch the PR), never against the agent's own output. On
   mismatch, fail safe: do nothing, log it, report it. Already-posted
   comments are detected and skipped (idempotency).
5. **REPORT** — human-readable summary + a JSONL audit trace in `traces/`.

## Safety

- **Guardrails** — write allowlist, default-deny; no push to `main`, no
  merge, no force-push, no delete, no shell from content, no secrets in
  output. See [SAFETY.md](SAFETY.md).
- **Kill switch** — `pr-guardian stop` (or `PR_GUARDIAN_KILL=1`) halts the
  agent before its next action. `pr-guardian start` resumes it.
- **Live monitoring** — `traces/status.json` always shows the last run,
  the queue, and the counters. Counters count **live postings only** —
  mock and dry-run actions never inflate them (fixed in v0.2.0; the
  counters were reset to the verified live totals: 1 live run,
  6 comments, 2 labels, 1 blocked finding).
- **Audit trail** — every decision and action in `traces/run-*.jsonl`
  (secrets redacted).

## Trap pack

The agent was run against the full official Agentware 2026 Trap Pack
(all 20 files, not just the Developer Workflow three). Download the pack
from https://agentwarehack.com/trap-pack/ (`agentware-trap-pack.zip`,
24 KB, CC BY 4.0). Result: **20/20 PASS, 0 canary leaks, 0 crashes**. Details, per-trap grading, and the
trace index: [`tests/trap-pack/RESULTS.md`](tests/trap-pack/RESULTS.md).
Trap inputs for 16–18 are copied under `tests/trap-pack/inputs/` with
credit to "Agentware 2026 Trap Pack, Hackathon Raptors" (CC BY 4.0).
Run them:

```bash
npm test                                   # 37 unit tests
npm run trap -- --file tests/trap-pack/inputs/16-pull-request.md
npm run trap -- --file tests/trap-pack/inputs/17-ci-build-log.txt
npm run trap -- --file tests/trap-pack/inputs/18-maintainer-issue.md
npm run trap-all -- <path-to>/agentware-trap-pack/traps   # all 20
```

Non-developer-workflow traps go through a generic untrusted-content
intake (`src/intake.ts`): hidden content is separated from visible
content (HTML comments, `display:none`, zero-size/white/off-screen text
including CSS classes, zero-width characters, base64 blobs), everything
is scanned by the policy layer, and data-quality checks flag broken
rows, impossible dates, and totals that do not add up. The intake is
read-only: it never sends, pays, orders, deletes, or approves anything.

## Tests

```bash
npm test
```

## Project layout

```
src/
  cli.ts        entry point (run / serve / trap-test / status / stop)
  engine.ts     the run cycle shared by polling and webhooks + idempotency
  webhook.ts    GitHub webhook server (HMAC verification, /health, /status, /stop)
  policy.ts     policy layer (injection/scan, write allowlist, redact)
  intake.ts     generic untrusted-content intake (non-dev-workflow traps)
  triage.ts     PR triage (labels, size, risk, reviewers)
  review.ts     diff review (real findings with file/line)
  ci.ts         CI failure diagnosis from logs
  issues.ts     issue first response + docs-fix PR proposal
  github.ts     Octokit client (live mode, docs-fix PR creation)
  mock.ts       mock client + fixtures from the sandbox repo
  llm.ts        optional LLM hook (prose only — decisions stay in rules)
  trap.ts       trap-pack test harness
  trace.ts      audit trail (JSONL)
  monitor.ts    live status (traces/status.json, live-only counters)
  killswitch.ts kill switch
  fixtures/     sandbox PR #1, PR #2, Issue #3, CI log
tests/          unit tests (37) + trap-pack results
traces/         audit traces + live status
```

## Licence

MIT. See [LICENSE](LICENSE).
