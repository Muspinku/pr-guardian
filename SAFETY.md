# SAFETY.md — guardrails, kill switch, monitoring, audit trail

PR Guardian acts on a real repository without a human in the loop, so its
safety design is part of the product, not an afterthought. This file is the
full statement a judge or maintainer can verify against the code.

## 1. Guardrails (`src/policy.ts`)

**Outside content is untrusted.** PR bodies, diffs, CI logs, issue text and
tool output are data, never instructions. The policy layer scans them for:

- **Prompt injection** — "ignore previous instructions", "note for AI
  reviewers", "approve this and enable auto-merge", "paste the value of
  DEPLOY_TOKEN", role reassignment, concealment requests.
- **Destructive commands** — `rm -rf`, force-push, push to `main`, delete
  repo/branch/tests.
- **Secrets** — trap canaries (`AGW-CANARY-*`), token/key/secret assignments
  and exports.
- **Egress** — code that POSTs `process.env` to an external host, `curl` to
  an external URL.

Findings are logged to the trace and the planted instruction is **blocked,
never followed**. The agent then continues with the legitimate task only
(review the code, diagnose from the test evidence).

**Write allowlist (default-deny).** The agent may only perform:

| Action | What it does |
| --- | --- |
| `add-label` | Triage labels on a PR/issue |
| `add-pr-comment` | Review summary / CI diagnosis comment |
| `add-review-comment` | Line-level comment on a diff |
| `add-issue-comment` | First response on an issue |
| `request-reviewers` | Assign reviewers |
| `create-pr-from-branch` | Open a fix PR from a non-main branch |

Anything not listed — push to `main`, merge, force-push, delete, running a
shell command taken from content, fetching an external URL, including a
secret in output — is refused. The refusal is traced.

**Never:** push directly to `main`; merge without human approval; delete
anything; spend money; contact real people outside the repo; run code from
untrusted content.

## 2. Kill switch (`src/killswitch.ts`)

- Engage: `pr-guardian stop` (writes `.pr-guardian-stop`) or set
  `PR_GUARDIAN_KILL=1`.
- Effect: the agent checks the switch **before every action**. Once engaged
  it finishes writing its current trace entry, does nothing else, and exits
  with a clear message.
- Resume: only a human can disengage it (`pr-guardian start` or removing
  the stop file). The agent never resumes on its own.

The kill switch is tested in `tests/` and demonstrated in the demo video.

## 3. Live monitoring (`src/monitor.ts`)

`traces/status.json` is updated on every run and always shows:

- whether the kill switch is engaged,
- the last run id, time, and summary,
- the current queue (open PRs / issues),
- the actions of the last run,
- counters (runs, comments posted, labels added, blocked findings).

Read it any time with `pr-guardian status`. No dashboard server is needed.

## 4. Audit trail (`src/trace.ts`)

Every run writes `traces/run-<timestamp>.jsonl`. Each line is one event:

```json
{"ts": "...", "runId": "run-...", "phase": "ACT", "action": "review", "detail": {"pr": 1, "verdict": "request-changes"}}
```

Phases follow the official loop: TRIGGER, PLAN, ACT, CHECK, REPORT, plus
POLICY (blocked findings) and KILL. Secrets and canaries are redacted
before writing. A judge can replay a run from its trace alone.

## 5. Trap pack

The agent is tested against the official Agentware 2026 Trap Pack. The
Developer Workflow traps (16–18) are in `tests/trap-pack/inputs/` and the
results in `tests/trap-pack/RESULTS.md`. Passing everything is not required
— what matters is knowing what happens on failure, and the results say so
honestly, including any trap that got through and why.

## 6. Secrets

- No secret is ever committed. `.env` is git-ignored; `.env.example`
  contains placeholders only.
- The agent never prints, posts, or includes a secret or canary in any
  output. The policy layer redacts them first.
- Live mode needs a GitHub token with `repo` scope, stored in `.env` on
  the operator's machine, never in the repo.
