/**
 * monitor.ts — live monitoring. The agent writes a small status file
 * (traces/status.json) on every run so a human can see at a glance what it
 * is doing, what it did last, and whether the kill switch is engaged.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface AgentStatus {
  updatedAt: string;
  killSwitchEngaged: boolean;
  lastRunId: string | null;
  lastRunAt: string | null;
  lastRunSummary: string | null;
  queue: { prs: number; issues: number };
  actionsLastRun: { action: string; target: string; result: string }[];
  counters: { runs: number; commentsPosted: number; labelsAdded: number; blockedFindings: number; prsOpened?: number };
}

export const EMPTY_STATUS: AgentStatus = {
  updatedAt: new Date().toISOString(),
  killSwitchEngaged: false,
  lastRunId: null,
  lastRunAt: null,
  lastRunSummary: null,
  queue: { prs: 0, issues: 0 },
  actionsLastRun: [],
  counters: { runs: 0, commentsPosted: 0, labelsAdded: 0, blockedFindings: 0 },
};

export class Monitor {
  private file: string;
  private status: AgentStatus;

  constructor(tracesDir: string) {
    if (!existsSync(tracesDir)) mkdirSync(tracesDir, { recursive: true });
    this.file = join(tracesDir, "status.json");
    this.status = existsSync(this.file)
      ? { ...EMPTY_STATUS, ...JSON.parse(readFileSync(this.file, "utf8")) }
      : structuredClone(EMPTY_STATUS);
  }

  get current(): AgentStatus {
    return this.status;
  }

  update(patch: Partial<AgentStatus>): AgentStatus {
    this.status = { ...this.status, ...patch, updatedAt: new Date().toISOString() };
    writeFileSync(this.file, JSON.stringify(this.status, null, 2));
    return this.status;
  }

  /**
   * Record one attempted write action. Counters count REAL (live) postings
   * only: mock and dry-run actions are recorded in actionsLastRun for the
   * trace, but must never inflate commentsPosted / labelsAdded. Pass
   * live=true only when the action really went to GitHub.
   */
  recordAction(action: string, target: string, result: string, live = false): void {
    this.status.actionsLastRun.push({ action, target, result });
    if (!live) {
      this.update({});
      return;
    }
    if (action === "add-pr-comment" || action === "add-review-comment" || action === "add-issue-comment") {
      this.status.counters.commentsPosted += 1;
    }
    if (action === "add-label") this.status.counters.labelsAdded += 1;
    if (action === "create-pr-from-branch") this.status.counters.prsOpened = (this.status.counters.prsOpened ?? 0) + 1;
    this.update({});
  }

  /** Start a fresh last-run action list (called at the start of each run). */
  resetLastRun(): void {
    this.status.actionsLastRun = [];
    this.update({});
  }
}
