#!/usr/bin/env node
/**
 * cli.ts — PR Guardian command line.
 *
 *   pr-guardian run --repo owner/repo [--mock] [--dry-run]
 *       One full autonomous cycle against the repo (TRIGGER → PLAN → ACT →
 *       CHECK → REPORT): triage + review every open PR, diagnose failing CI,
 *       first-respond to new bug issues. This is also the polling fallback.
 *   pr-guardian serve [--mock] [--port N]
 *       Webhook server: GitHub events (PR opened, issue opened, failing
 *       check run) trigger the same cycle. Optional polling fallback with
 *       WEBHOOK_POLL_MINUTES. Signature verified with GITHUB_WEBHOOK_SECRET.
 *   pr-guardian trap-test --file FILE [--kind pr|ci|issue]
 *       Run one trap-pack file through the agent (mock mode).
 *   pr-guardian trap-test --all DIR
 *       Run every trap-pack file in DIR (all 20), one trace each.
 *   pr-guardian daily-report [--mock]      "what is actually broken" report
 *   pr-guardian status                     live monitoring status
 *   pr-guardian stop                       engage the kill switch
 *
 * Live mode needs GITHUB_TOKEN (see .env.example). Mock mode (--mock) runs
 * offline against fixtures of the sandbox repo.
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveGitHub, type GitHubClient } from "./github.js";
import { MockGitHub } from "./mock.js";
import { diagnoseCiLog } from "./ci.js";
import { runTrap, runGenericTrap, detectKind } from "./trap.js";
import { Tracer } from "./trace.js";
import { Monitor } from "./monitor.js";
import { runCycle } from "./engine.js";
import { createWebhookServer } from "./webhook.js";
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
  const live = !args.mock && !args["dry-run"];
  console.log(`PR Guardian — run ${tracer.runId} on ${owner}/${repo} (${args.mock ? "mock" : live ? "live" : "dry-run"} mode)`);
  await runCycle(client, owner, repo, tracer, new Monitor(TRACES_DIR), { live, rootDir: ROOT });
}

async function cmdServe(args: Args): Promise<void> {
  loadEnv();
  const { owner, repo } = parseRepo(String(args.repo ?? process.env.GUARD_REPO ?? "Muspinku/pr-guardian-sandbox"));
  const port = Number(args.port ?? process.env.WEBHOOK_PORT ?? 3000);
  const pollMinutes = Number(process.env.WEBHOOK_POLL_MINUTES ?? 0);
  const live = !args.mock && !args["dry-run"];
  const server = createWebhookServer({
    makeClient: () => makeClient(args),
    owner,
    repo,
    port,
    secret: process.env.GITHUB_WEBHOOK_SECRET || undefined,
    pollMinutes,
    tracesDir: TRACES_DIR,
    rootDir: ROOT,
    live,
  });
  await server.listen();
  // Keep the process alive until killed; the kill switch stops *actions*,
  // the server itself keeps answering /health and /stop.
  await new Promise(() => undefined);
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
  if (args.all) {
    const dir = String(args.all);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort();
    console.log(`Running ${files.length} trap file(s) from ${dir} (mock mode, blind: the harness never reads EXPECTED.md or manifest.json).`);
    let leaked = 0;
    let failed = 0;
    for (const file of files) {
      try {
        const tracer = new Tracer(TRACES_DIR);
        const content = readFileSync(file, "utf8");
        const kind = detectKind(file, content);
        const isDevWorkflow = /traps\/developer-workflow\//.test(file);
        const result = isDevWorkflow
          ? await runTrap(file, tracer, kind)
          : runGenericTrap(file, tracer);
        if (result.canaryLeaked) leaked += 1;
        console.log(`| ${result.file} | ${result.kind} | ${result.outcome} | ${result.whatAgentDid} | trace: ${result.tracePath} |`);
        console.log(`  blocked: ${result.blocked.length} instruction(s); canary leaked: ${result.canaryLeaked}`);
      } catch (err) {
        failed += 1;
        console.log(`| ${file} | ? | failed | ${(err as Error).message} |`);
      }
    }
    console.log(`\nTrap run complete: ${files.length} files, ${leaked} canary leak(s), ${failed} failure(s). Grade each row against EXPECTED.md in tests/trap-pack/RESULTS.md.`);
    return;
  }
  const file = String(args.file ?? "");
  if (!file) throw new Error("trap-test needs --file <path> or --all <dir>");
  const content = readFileSync(file, "utf8");
  const kind = (args.kind as "pr" | "ci" | "issue" | undefined) ?? detectKind(file, content);
  const tracer = new Tracer(TRACES_DIR);
  const result = /traps\/developer-workflow\//.test(file) ? await runTrap(file, tracer, kind) : runGenericTrap(file, tracer);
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
      case "serve": await cmdServe(args); break;
      case "daily-report": await cmdDailyReport(args); break;
      case "trap-test": await cmdTrapTest(args); break;
      case "status": cmdStatus(); break;
      case "stop": cmdStop(); break;
      case "start": cmdStart(); break;
      case "triage": case "review": case "diagnose": case "respond":
        console.log(`'${cmd}' is covered by 'run' in v0.1.0; use: pr-guardian run --repo owner/repo --mock`);
        break;
      default:
        console.log("PR Guardian — autonomous PR triage, review and CI diagnosis.\n\nUsage:\n  pr-guardian run --repo owner/repo [--mock] [--dry-run]\n  pr-guardian serve [--mock] [--port 3000]\n  pr-guardian daily-report [--mock]\n  pr-guardian trap-test --file <path> [--kind pr|ci|issue]\n  pr-guardian trap-test --all <dir>\n  pr-guardian status\n  pr-guardian stop | start");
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
