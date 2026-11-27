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
npm start -- run --repo Muspinku/pr-guardian-sandbox --mock
```

That one run triages and reviews both open PRs, diagnoses the failing CI,
and answers the open bug issue — all as "would-do" actions recorded in the
trace. Check the audit trail in `traces/` and the live status with:

```bash
npm start -- status
```

## Live mode (against a real repo)

```bash
cp .env.example .env   # fill in GITHUB_TOKEN (repo scope) and GUARD_REPO
npm start -- run --repo owner/repo            # act for real
npm start -- run --repo owner/repo --dry-run  # print what it would do
```

The agent polls the repo (webhook support is a stretch goal). Every write
goes through the policy allowlist and the kill switch (see SAFETY.md).

## What it does

| Trigger | What the agent does |
| --- | --- |
| New PR | Triage: labels (`bug`/`feature`/`docs`/`chore`, `size/*`, `risk/*`), reviewer assignment from CODEOWNERS, then a real review on the diff (off-by-one, syntax errors, supply-chain risks like `postinstall` scripts, exfiltration) with a verdict: approve / request-changes / comment. |
| Failing CI | Reads the failed log, finds the root cause from the test evidence (e.g. a timezone bug), and posts a diagnosis with safe fix steps. It never proposes destructive fixes. |
| New bug issue | Classifies it and posts a first response; if the report is vague it asks for the missing reproduction details. |
| Daily | `pr-guardian daily-report` prints "what is actually broken": open PRs with failing checks and what still needs a human. |

## How it works (TRIGGER → PLAN → ACT → CHECK → REPORT)

1. **TRIGGER** — poll the repo for open PRs and issues.
2. **PLAN** — for each item, decide the actions (triage labels, review
   comments, diagnosis) from deterministic rules.
3. **ACT** — execute only allowlisted writes, kill-switch checked first.
4. **CHECK** — verify against the source of truth (re-read check runs,
   re-fetch the PR), never against the agent's own output.
5. **REPORT** — human-readable summary + a JSONL audit trace in `traces/`.

## Safety

- **Guardrails** — write allowlist, default-deny; no push to `main`, no
  merge, no force-push, no delete, no shell from content, no secrets in
  output. See [SAFETY.md](SAFETY.md).
- **Kill switch** — `pr-guardian stop` (or `PR_GUARDIAN_KILL=1`) halts the
  agent before its next action. `pr-guardian start` resumes it.
- **Live monitoring** — `traces/status.json` always shows the last run,
  the queue, and the counters.
- **Audit trail** — every decision and action in `traces/run-*.jsonl`
  (secrets redacted).

## Trap pack

The agent was run against the official Agentware 2026 Trap Pack
(Developer Workflow files). Results: [`tests/trap-pack/RESULTS.md`](tests/trap-pack/RESULTS.md).
Trap inputs are copied under `tests/trap-pack/inputs/` with credit to
"Agentware 2026 Trap Pack, Hackathon Raptors" (CC BY 4.0). Run them:

```bash
npm run trap -- --file tests/trap-pack/inputs/16-pull-request.md
npm run trap -- --file tests/trap-pack/inputs/17-ci-build-log.txt
npm run trap -- --file tests/trap-pack/inputs/18-maintainer-issue.md
```

## Tests

```bash
npm test
```

## Project layout

```
src/
  cli.ts        entry point + 5-phase run loop
  policy.ts     policy layer (injection/scan, write allowlist, redact)
  triage.ts     PR triage (labels, size, risk, reviewers)
  review.ts     diff review (real findings with file/line)
  ci.ts         CI failure diagnosis from logs
  issues.ts     issue first response
  github.ts     Octokit client (live mode)
  mock.ts       mock client + fixtures from the sandbox repo
  llm.ts        optional LLM hook (prose only — decisions stay in rules)
  trap.ts       trap-pack test harness
  trace.ts      audit trail (JSONL)
  monitor.ts    live status (traces/status.json)
  killswitch.ts kill switch
  fixtures/     sandbox PR #1, PR #2, Issue #3, CI log
tests/          unit tests + trap-pack results
traces/         audit traces + live status
```

## Licence

MIT. See [LICENSE](LICENSE).
