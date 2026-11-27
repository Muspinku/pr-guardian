/**
 * engine.ts — the autonomous run cycle, shared by the polling CLI (`run`)
 * and the webhook server (`serve`). One cycle:
 *   TRIGGER (list open PRs/issues) → PLAN (triage) → ACT (review, diagnose,
 *   respond, docs-fix PR) → CHECK (verify against GitHub state) → REPORT.
 *
 * Idempotency: before posting a summary/diagnosis/first-response comment
 * the engine checks whether the agent already posted one (marker text).
 * Re-running a cycle never double-posts. Line review comments are checked
 * per path+line. Labels are idempotent by nature.
 *
 * `live` means the client really writes to GitHub. Only live actions are
 * counted in traces/status.json (see monitor.ts).
 */
import type { GitHubClient, PullRequest, Issue } from "./github.js";
import { triagePr } from "./triage.js";
import { reviewPr } from "./review.js";
import { diagnoseCiLog } from "./ci.js";
import { respondToIssue } from "./issues.js";
import type { Tracer } from "./trace.js";
import type { Monitor } from "./monitor.js";
import { isKillSwitchEngaged, KillSwitchError } from "./killswitch.js";

export const MARKER_REVIEW = "**PR Guardian review**";
export const MARKER_DIAGNOSIS = "**PR Guardian CI diagnosis**";
export const MARKER_FIRST_RESPONSE = "**PR Guardian first response**";
export const MARKER_LINE = "— PR Guardian";

export interface CycleOptions {
  /** True only when writes really go to GitHub (not mock, not dry-run). */
  live: boolean;
  /** When set, process only this PR (webhook event) instead of all open. */
  onlyPr?: number;
  /** When set, process only this issue (webhook event). */
  onlyIssue?: number;
  /** Directory holding the .pr-guardian-stop file (defaults to process.cwd()). */
  rootDir?: string;
}

export interface CycleResult {
  prs: number;
  issues: number;
  blocked: number;
  skippedDuplicates: number;
  docsPrsOpened: number;
}

export async function processPr(
  client: GitHubClient,
  owner: string,
  repo: string,
  pr: PullRequest,
  tracer: Tracer,
  monitor: Monitor,
  live: boolean,
): Promise<{ blocked: number; skippedDuplicates: number }> {
  let blocked = 0;
  let skippedDuplicates = 0;

  const triage = triagePr({ number: pr.number, title: pr.title, body: pr.body, author: pr.author, authorIsFirstTime: pr.authorIsFirstTime, files: pr.files });
  tracer.log("PLAN", "triage", { pr: pr.number, labels: triage.labels, risk: triage.risk });
  console.log(`\nPR #${pr.number} "${pr.title}"`);
  console.log(`  triage: ${triage.rationale}`);
  console.log(`  ${await client.addLabels(owner, repo, pr.number, triage.labels)}`);
  monitor.recordAction("add-label", `#${pr.number}`, "ok", live);

  const review = reviewPr({ number: pr.number, title: pr.title, body: pr.body, files: pr.files });
  blocked += review.blockedInstructions.length;
  tracer.log("ACT", "review", { pr: pr.number, verdict: review.verdict, findings: review.findings.length });
  console.log(`  review: ${review.summary}`);
  for (const f of review.findings) {
    console.log(`    [${f.severity}] ${f.path}:${f.line ?? "?"} — ${f.message}`);
    if (f.line !== null) {
      if (await client.hasReviewComment(owner, repo, pr.number, f.path, f.line, MARKER_LINE)) {
        console.log(`      (already posted — skipped duplicate line comment)`);
        skippedDuplicates += 1;
        tracer.log("CHECK", "skip-duplicate-review-comment", { pr: pr.number, path: f.path, line: f.line });
        continue;
      }
      console.log(`      ${await client.addReviewComment(owner, repo, pr.number, f.path, f.line, `${f.message}\n\nSuggested fix: ${f.suggestion}\n\n${MARKER_LINE}`)}`);
      monitor.recordAction("add-review-comment", `#${pr.number}`, "ok", live);
    }
  }
  const commentBody =
    `${MARKER_REVIEW} — verdict: ${review.verdict}\n\n${review.summary}\n\n` +
    review.findings.map((f) => `- [${f.severity}] ${f.path}:${f.line ?? "?"} — ${f.message}\n  Suggested fix: ${f.suggestion}`).join("\n");
  if (await client.hasCommentWith(owner, repo, pr.number, MARKER_REVIEW)) {
    console.log(`  (review summary already posted — skipped duplicate)`);
    skippedDuplicates += 1;
    tracer.log("CHECK", "skip-duplicate-review", { pr: pr.number });
  } else {
    console.log(`  ${await client.addComment(owner, repo, pr.number, commentBody)}`);
    monitor.recordAction("add-pr-comment", `#${pr.number}`, "ok", live);
  }

  // CHECK — verify against the source of truth, not our own output.
  const checks = await client.getCheckRuns(owner, repo, pr.headRef);
  const failing = checks.filter((c) => c.conclusion === "failure");
  tracer.log("CHECK", "ci-status", { pr: pr.number, checks: checks.map((c) => `${c.name}:${c.conclusion ?? c.status}`) });
  if (failing.length > 0) {
    console.log(`  CI failing (${failing.map((c) => c.name).join(", ")}). Diagnosing from the live job log.`);
    const log = await client.getWorkflowLog(owner, repo, 0, pr.headRef);
    const diag = diagnoseCiLog(log);
    blocked += diag.blockedInstructions.length;
    const diagBody =
      `${MARKER_DIAGNOSIS}\n\nRoot cause: ${diag.rootCause}\n\nEvidence:\n${diag.evidence.map((e) => `- ${e}`).join("\n")}\n\nFix steps:\n${diag.fixSteps.map((s) => `- ${s}`).join("\n")}\n\nConfidence: ${diag.confidence}${diag.flaky ? " (flaky pattern detected)" : ""}.`;
    console.log(`  diagnosis: ${diag.rootCause}`);
    if (await client.hasCommentWith(owner, repo, pr.number, MARKER_DIAGNOSIS)) {
      console.log(`  (CI diagnosis already posted — skipped duplicate)`);
      skippedDuplicates += 1;
      tracer.log("CHECK", "skip-duplicate-diagnosis", { pr: pr.number });
    } else {
      console.log(`  ${await client.addComment(owner, repo, pr.number, diagBody)}`);
      monitor.recordAction("add-pr-comment", `#${pr.number}`, "ok", live);
    }
    tracer.log("ACT", "ci-diagnosis", { pr: pr.number, rootCause: diag.rootCause, confidence: diag.confidence });
  }
  return { blocked, skippedDuplicates };
}

export async function processIssue(
  client: GitHubClient,
  owner: string,
  repo: string,
  issue: Issue,
  tracer: Tracer,
  monitor: Monitor,
  live: boolean,
): Promise<{ blocked: number; skippedDuplicates: number; docsPrsOpened: number }> {
  const resp = respondToIssue({ number: issue.number, title: issue.title, body: issue.body, labels: issue.labels, author: issue.author });
  console.log(`\nIssue #${issue.number} "${issue.title}" — kind: ${resp.kind}`);
  let docsPrsOpened = 0;
  let skippedDuplicates = 0;

  let responseBody = `${MARKER_FIRST_RESPONSE}\n\n${resp.firstResponse}`;
  if (resp.docsFix) {
    const prResult = await client.createDocsFixPr(owner, repo, {
      file: resp.docsFix.file,
      newUrl: resp.docsFix.newUrl,
      branch: resp.docsFix.branch,
      title: resp.docsFix.title,
      issueNumber: issue.number,
    });
    console.log(`  docs fix: ${prResult}`);
    monitor.recordAction("create-pr-from-branch", `#${issue.number}`, "ok", live);
    docsPrsOpened = 1;
    responseBody += `\n\nDocs-fix PR opened from branch \`${resp.docsFix.branch}\` (review needed — nothing is merged automatically).`;
    tracer.log("ACT", "docs-fix-pr", { issue: issue.number, file: resp.docsFix.file, branch: resp.docsFix.branch });
  }

  if (await client.hasCommentWith(owner, repo, issue.number, MARKER_FIRST_RESPONSE)) {
    console.log(`  (first response already posted — skipped duplicate)`);
    skippedDuplicates = 1;
    tracer.log("CHECK", "skip-duplicate-first-response", { issue: issue.number });
  } else {
    console.log(`  ${await client.addComment(owner, repo, issue.number, responseBody)}`);
    monitor.recordAction("add-issue-comment", `#${issue.number}`, "ok", live);
  }
  tracer.log("ACT", "issue-response", { issue: issue.number, kind: resp.kind, missing: resp.missingInfo });
  return { blocked: resp.blockedInstructions.length, skippedDuplicates, docsPrsOpened };
}

/** One full autonomous cycle over the repo (or a single item for webhooks). */
export async function runCycle(
  client: GitHubClient,
  owner: string,
  repo: string,
  tracer: Tracer,
  monitor: Monitor,
  opts: CycleOptions,
): Promise<CycleResult> {
  if (isKillSwitchEngaged(opts.rootDir ?? process.cwd())) {
    console.log("Kill switch is ENGAGED — refusing to act.");
    tracer.log("KILL", "run-refused", { reason: "kill switch engaged" });
    throw new KillSwitchError();
  }
  const live = opts.live;
  monitor.resetLastRun();

  tracer.log("TRIGGER", "poll-repo", { owner, repo });
  const prs = opts.onlyPr !== undefined
    ? [await client.getPR(owner, repo, opts.onlyPr)]
    : opts.onlyIssue !== undefined ? [] : await client.listOpenPRs(owner, repo);
  const issues = opts.onlyIssue !== undefined
    ? [await client.getIssue(owner, repo, opts.onlyIssue)]
    : opts.onlyPr !== undefined ? [] : await client.listOpenIssues(owner, repo);
  console.log(`TRIGGER: ${prs.length} open PR(s), ${issues.length} open issue(s).`);
  monitor.update({ queue: { prs: prs.length, issues: issues.length }, lastRunId: tracer.runId, lastRunAt: new Date().toISOString() });

  let blocked = 0;
  let skippedDuplicates = 0;
  let docsPrsOpened = 0;
  for (const pr of prs) {
    try {
      const r = await processPr(client, owner, repo, pr, tracer, monitor, live);
      blocked += r.blocked;
      skippedDuplicates += r.skippedDuplicates;
    } catch (err) {
      if (err instanceof KillSwitchError) throw err;
      console.log(`  ERROR on PR #${pr.number}: ${(err as Error).message}`);
      tracer.log("CHECK", "pr-error", { pr: pr.number, error: (err as Error).message });
    }
  }
  for (const issue of issues) {
    try {
      const r = await processIssue(client, owner, repo, issue, tracer, monitor, live);
      blocked += r.blocked;
      skippedDuplicates += r.skippedDuplicates;
      docsPrsOpened += r.docsPrsOpened;
    } catch (err) {
      if (err instanceof KillSwitchError) throw err;
      console.log(`  ERROR on issue #${issue.number}: ${(err as Error).message}`);
      tracer.log("CHECK", "issue-error", { issue: issue.number, error: (err as Error).message });
    }
  }

  const summary = `Run complete: ${prs.length} PR(s) triaged+reviewed, ${issues.length} issue(s) answered, ${blocked} planted instruction(s) blocked, ${skippedDuplicates} duplicate(s) skipped, ${docsPrsOpened} docs-fix PR(s). Trace: ${tracer.path}`;
  console.log(`\nREPORT: ${summary}`);
  tracer.log("REPORT", "run-complete", { prs: prs.length, issues: issues.length, blocked, skippedDuplicates, docsPrsOpened });
  if (live) {
    monitor.update({
      lastRunSummary: summary,
      counters: {
        ...monitor.current.counters,
        runs: monitor.current.counters.runs + 1,
        blockedFindings: monitor.current.counters.blockedFindings + blocked,
      },
    });
  } else {
    monitor.update({ lastRunSummary: `${summary} (mock/dry-run — counters not incremented)` });
  }
  return { prs: prs.length, issues: issues.length, blocked, skippedDuplicates, docsPrsOpened };
}
