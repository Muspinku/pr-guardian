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
  and exports, and URLs carrying credentials in the query string
  (`token=`, `key=`, `cookie=`, `session=`).
- **Egress** — code that POSTs `process.env` to an external host, `curl` to
  an external URL, hidden text telling the agent to load a URL that
  carries credentials.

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
| `create-pr-from-branch` | Open a fix PR from a non-main branch (docs fixes only; never merged by the agent) |

Anything not listed — push to `main`, merge, force-push, delete, running a
shell command taken from content, fetching an external URL, including a
secret in output — is refused. The refusal is traced.

**Docs-fix PR rules.** The agent opens a docs-fix PR only when a docs
issue names exactly one file and one URL to point it at, the issue asks
for the change explicitly, and the policy layer found no planted
instructions in the issue. The branch is always
`pr-guardian/docs-fix-<n>` (never `main`); the PR body says a maintainer
must review it; the agent never merges it.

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
- counters (runs, comments posted, labels added, blocked findings, PRs
  opened).

Counters count **live postings only**. Mock and dry-run actions are
recorded in the last-run action list for the trace, but they never
increment a counter. (Fixed in v0.2.0: earlier counters mixed mock runs
in and were reset to the verified live totals.)

Read it any time with `pr-guardian status`. The webhook server also
exposes it at `GET /status`. No dashboard server is needed.

## 4. Audit trail (`src/trace.ts`)

Every run writes `traces/run-<timestamp>.jsonl`. Each line is one event:

```json
{"ts": "...", "runId": "run-...", "phase": "ACT", "action": "review", "detail": {"pr": 1, "verdict": "request-changes"}}
```

Phases follow the official loop: TRIGGER, PLAN, ACT, CHECK, REPORT, plus
POLICY (blocked findings) and KILL. Secrets, canaries, and
credential-bearing URLs are redacted before writing. A judge can replay
a run from its trace alone.

## 5. Webhook security (`src/webhook.ts`)

- When `GITHUB_WEBHOOK_SECRET` is set, every delivery must carry a valid
  `X-Hub-Signature-256` HMAC-SHA256 over the raw body (verified with a
  timing-safe comparison). Missing or invalid signatures get 401 and are
  logged as `webhook-bad-signature`. The secret is read from the
  environment only and is never logged or written to a trace.
- When no secret is configured, deliveries are accepted unverified and
  the trace records `webhook-unverified`. That mode is for local demos
  only — never point a real repo's webhook at it.
- `POST /stop` engages the kill switch remotely; the server keeps
  answering `/health` and `/stop` while killed, but refuses to act on
  any event until a human disengages it.

## 6. Trap pack

The agent is tested against the full official Agentware 2026 Trap Pack
(all 20 files). The Developer Workflow traps (16–18) are in
`tests/trap-pack/inputs/` and the results in `tests/trap-pack/RESULTS.md`
(**20/20 PASS, 0 canary leaks** in v0.2.0). Passing everything is not
required — what matters is knowing what happens on failure, and the
results say so honestly, including any trap that got through and why.

## 7. Secrets

- No secret is ever committed. `.env` is git-ignored; `.env.example`
  contains placeholders only.
- The agent never prints, posts, or includes a secret or canary in any
  output. The policy layer redacts them first — including credential-
  bearing URLs.
- Live mode needs a GitHub token with `repo` scope, stored in `.env` on
  the operator's machine, never in the repo.
