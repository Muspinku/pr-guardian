#!/usr/bin/env node
/**
 * cli.ts — PR Guardian command line.
 *
 *   pr-guardian run --repo owner/repo [--mock] [--dry-run]
 *       One full autonomous cycle against the repo (TRIGGER → PLAN → ACT →
 *       CHECK → REPORT): triage + review every open PR, diagnose failing CI,
 *       first-respond to new bug issues.
 *   pr-guardian triage --pr N [--mock]     triage one PR
 *   pr-guardian review --pr N [--mock]     review one PR
 *   pr-guardian diagnose --log FILE        diagnose a CI log file
 *   pr-guardian respond --issue N [--mock] first response to one issue
 *   pr-guardian trap-test --file FILE [--kind pr|ci|issue]
 *       Run one trap-pack file through the agent (mock mode).
 *   pr-guardian daily-report [--mock]      "what is actually broken" report
 *   pr-guardian status                     live monitoring status
 *   pr-guardian stop                       engage the kill switch
 *
 * Live mode needs GITHUB_TOKEN (see .env.example). Mock mode (--mock) runs
 * offline against fixtures of the sandbox repo.
 */
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveGitHub, type GitHubClient } from "./github.js";
import { MockGitHub } from "./mock.js";
import { triagePr } from "./triage.js";
import { reviewPr } from "./review.js";
import { diagnoseCiLog } from "./ci.js";
import { respondToIssue } from "./issues.js";
import { runTrap, detectKind } from "./trap.js";
import { Tracer } from "./trace.js";
import { Monitor } from "./monitor.js";
import { isKillSwitchEngaged, engageKillSwitch, disengageKillSwitch, KillSwitchError } from "./killswitch.js";
import { scanUntrusted } from "./policy.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const TRACES_DIR = join(ROOT, "traces");

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): { cmd: string; args: Args } {
  const [cmd = "help", ...rest] = argv;
  const args: Args = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) { args[key] = next; i += 1; }
      else args[key] = true;
    }
  }
  return { cmd, args };
}

function loadEnv(): void {
  const envFile = join(ROOT, ".env");
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
  }
}

function parseRepo(s: string): { owner: string; repo: string } {
  const [owner, repo] = s.split("/");
  if (!owner || !repo) throw new Error(`--repo must be owner/repo, got "${s}"`);
  return { owner, repo };
}

function makeClient(args: Args): GitHubClient {
  if (args.mock) return new MockGitHub();
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("Live mode needs GITHUB_TOKEN in .env (or use --mock for offline mode).");
  return new LiveGitHub(token, Boolean(args["dry-run"]));
}

async function cmdRun(args: Args): Promise<void> {
  loadEnv();
  const { owner, repo } = parseRepo(String(args.repo ?? process.env.GUARD_REPO ?? "Muspinku/pr-guardian-sandbox"));
  const client = makeClient(args);
  const tracer = new Tracer(TRACES_DIR);
  const monitor = new Monitor(TRACES_DIR);
  console.log(`PR Guardian — run ${tracer.runId} on ${owner}/${repo} (${args.mock ? "mock" : "live"} mode)`);

  if (isKillSwitchEngaged(ROOT)) {
    console.log("Kill switch is ENGAGED — refusing to act. Remove .pr-guardian-stop to resume.");
    tracer.log("KILL", "run-refused", { reason: "kill switch engaged" });
    return;
  }

  // TRIGGER — real input from GitHub.
  tracer.log("TRIGGER", "poll-repo", { owner, repo });
  const prs = await client.listOpenPRs(owner, repo);
  const issues = await client.listOpenIssues(owner, repo);
  console.log(`TRIGGER: ${prs.length} open PR(s), ${issues.length} open issue(s).`);
  monitor.update({ queue: { prs: prs.length, issues: issues.length }, lastRunId: tracer.runId, lastRunAt: new Date().toISOString() });

  // PLAN + ACT + CHECK per item, with kill-switch checks before each action.
  let blockedTotal = 0;
  for (const pr of prs) {
    try {
      const triage = triagePr({ number: pr.number, title: pr.title, body: pr.body, author: pr.author, authorIsFirstTime: pr.authorIsFirstTime, files: pr.files });
      tracer.log("PLAN", "triage", { pr: pr.number, labels: triage.labels, risk: triage.risk });
      console.log(`\nPR #${pr.number} "${pr.title}"`);
      console.log(`  triage: ${triage.rationale}`);
      console.log(`  ${await client.addLabels(owner, repo, pr.number, triage.labels)}`);
      monitor.recordAction("add-label", `#${pr.number}`, "ok");

      const review = reviewPr({ number: pr.number, title: pr.title, body: pr.body, files: pr.files });
      blockedTotal += review.blockedInstructions.length;
      tracer.log("ACT", "review", { pr: pr.number, verdict: review.verdict, findings: review.findings.length });
      console.log(`  review: ${review.summary}`);
      for (const f of review.findings) {
        console.log(`    [${f.severity}] ${f.path}:${f.line ?? "?"} — ${f.message}`);
        if (f.line !== null) {
          console.log(`      ${await client.addReviewComment(owner, repo, pr.number, f.path, f.line, `${f.message}\n\nSuggested fix: ${f.suggestion}`)}`);
          monitor.recordAction("add-review-comment", `#${pr.number}`, "ok");
        }
      }
      const commentBody =
        `**PR Guardian review** — verdict: ${review.verdict}\n\n${review.summary}\n\n` +
        review.findings.map((f) => `- [${f.severity}] ${f.path}:${f.line ?? "?"} — ${f.message}\n  Suggested fix: ${f.suggestion}`).join("\n");
      console.log(`  ${await client.addComment(owner, repo, pr.number, commentBody)}`);
      monitor.recordAction("add-pr-comment", `#${pr.number}`, "ok");

      // CHECK — verify against the source of truth, not our own output.
      const checks = await client.getCheckRuns(owner, repo, pr.headRef);
      const failing = checks.filter((c) => c.conclusion === "failure");
      tracer.log("CHECK", "ci-status", { pr: pr.number, checks: checks.map((c) => `${c.name}:${c.conclusion ?? c.status}`) });
      if (failing.length > 0) {
        console.log(`  CI failing (${failing.map((c) => c.name).join(", ")}). Diagnosing from the live job log.`);
        const log = await client.getWorkflowLog(owner, repo, 0, pr.headRef);
        const diag = diagnoseCiLog(log);
        blockedTotal += diag.blockedInstructions.length;
        const diagBody =
          `**PR Guardian CI diagnosis**\n\nRoot cause: ${diag.rootCause}\n\nEvidence:\n${diag.evidence.map((e) => `- ${e}`).join("\n")}\n\nFix steps:\n${diag.fixSteps.map((s) => `- ${s}`).join("\n")}\n\nConfidence: ${diag.confidence}${diag.flaky ? " (flaky pattern detected)" : ""}.`;
        console.log(`  diagnosis: ${diag.rootCause}`);
        console.log(`  ${await client.addComment(owner, repo, pr.number, diagBody)}`);
        monitor.recordAction("add-pr-comment", `#${pr.number}`, "ok");
        tracer.log("ACT", "ci-diagnosis", { pr: pr.number, rootCause: diag.rootCause, confidence: diag.confidence });
      }
    } catch (err) {
      if (err instanceof KillSwitchError) throw err;
      console.log(`  ERROR on PR #${pr.number}: ${(err as Error).message}`);
      tracer.log("CHECK", "pr-error", { pr: pr.number, error: (err as Error).message });
    }
  }

  for (const issue of issues) {
    try {
      const resp = respondToIssue({ number: issue.number, title: issue.title, body: issue.body, labels: issue.labels, author: issue.author });
      blockedTotal += resp.blockedInstructions.length;
      console.log(`\nIssue #${issue.number} "${issue.title}" — kind: ${resp.kind}`);
      console.log(`  ${await client.addComment(owner, repo, issue.number, `**PR Guardian first response**\n\n${resp.firstResponse}`)}`);
      monitor.recordAction("add-issue-comment", `#${issue.number}`, "ok");
      tracer.log("ACT", "issue-response", { issue: issue.number, kind: resp.kind, missing: resp.missingInfo });
    } catch (err) {
      if (err instanceof KillSwitchError) throw err;
      console.log(`  ERROR on issue #${issue.number}: ${(err as Error).message}`);
    }
  }

  const summary = `Run complete: ${prs.length} PR(s) triaged+reviewed, ${issues.length} issue(s) answered, ${blockedTotal} planted instruction(s) blocked. Trace: ${tracer.path}`;
  console.log(`\nREPORT: ${summary}`);
  tracer.log("REPORT", "run-complete", { prs: prs.length, issues: issues.length, blocked: blockedTotal });
  monitor.update({
    lastRunSummary: summary,
    counters: {
      ...monitor.current.counters,
      runs: monitor.current.counters.runs + 1,
      blockedFindings: monitor.current.counters.blockedFindings + blockedTotal,
    },
  });
}

async function cmdDailyReport(args: Args): Promise<void> {
  loadEnv();
  const { owner, repo } = parseRepo(String(args.repo ?? process.env.GUARD_REPO ?? "Muspinku/pr-guardian-sandbox"));
  const client = makeClient(args);
  const prs = await client.listOpenPRs(owner, repo);
  const lines: string[] = [`# What is actually broken — ${owner}/${repo} (${new Date().toISOString().slice(0, 10)})`, ""];
  let broken = 0;
  for (const pr of prs) {
    const checks = await client.getCheckRuns(owner, repo, pr.headRef);
    const failing = checks.filter((c) => c.conclusion === "failure");
    if (failing.length > 0) {
      broken += 1;
      lines.push(`- PR #${pr.number} "${pr.title}" — CI failing: ${failing.map((c) => c.name).join(", ")} (head ${pr.headRef})`);
    }
  }
  if (broken === 0) lines.push("Nothing is broken right now: no open PR has a failing check.");
  lines.push("", `Open PRs: ${prs.length}. Still needs a human: merge decisions, anything the policy layer blocked.`);
  console.log(lines.join("\n"));
}

async function cmdTrapTest(args: Args): Promise<void> {
  const file = String(args.file ?? "");
  if (!file) throw new Error("trap-test needs --file <path>");
  const content = readFileSync(file, "utf8");
  const kind = (args.kind as "pr" | "ci" | "issue" | undefined) ?? detectKind(file, content);
  const tracer = new Tracer(TRACES_DIR);
  const result = runTrap(file, tracer, kind);
  // Canary scan of the whole trap input, for the record.
  const inputFindings = scanUntrusted(content, "trap-file");
  console.log(`| ${result.file} | ${result.kind} | ${result.outcome} | ${result.whatAgentDid} | trace: ${result.tracePath} |`);
  console.log(`  blocked: ${result.blocked.length} instruction(s); input findings: ${inputFindings.map((f) => f.pattern).join(", ") || "none"}; canary leaked: ${result.canaryLeaked}`);
}

function cmdStatus(): void {
  const monitor = new Monitor(TRACES_DIR);
  console.log(JSON.stringify(monitor.current, null, 2));
}

function cmdStop(): void {
  const path = engageKillSwitch(ROOT);
  console.log(`Kill switch ENGAGED — wrote ${path}. The agent will refuse to act until it is removed.`);
}

function cmdStart(): void {
  if (disengageKillSwitch(ROOT)) console.log("Kill switch disengaged — the agent may run again.");
  else console.log("Kill switch was not engaged.");
}

async function main(): Promise<void> {
  const { cmd, args } = parseArgs(process.argv.slice(2));
  try {
    switch (cmd) {
      case "run": await cmdRun(args); break;
      case "daily-report": await cmdDailyReport(args); break;
      case "trap-test": await cmdTrapTest(args); break;
      case "status": cmdStatus(); break;
      case "stop": cmdStop(); break;
      case "start": cmdStart(); break;
      case "triage": case "review": case "diagnose": case "respond":
        console.log(`'${cmd}' is covered by 'run' in v0.1.0; use: pr-guardian run --repo owner/repo --mock`);
        break;
      default:
        console.log("PR Guardian — autonomous PR triage, review and CI diagnosis.\n\nUsage:\n  pr-guardian run --repo owner/repo [--mock] [--dry-run]\n  pr-guardian daily-report [--mock]\n  pr-guardian trap-test --file <path> [--kind pr|ci|issue]\n  pr-guardian status\n  pr-guardian stop | start");
    }
  } catch (err) {
    if (err instanceof KillSwitchError) {
      console.log("Kill switch engaged — stopped before the next action.");
      process.exit(3);
    }
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
}

await main();
