/**
 * trace.ts — audit trail. Every decision and action is appended as one JSONL
 * line to traces/run-<timestamp>.jsonl. Secrets are redacted by the policy
 * layer before anything is written here.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "./policy.js";

export type TracePhase = "TRIGGER" | "PLAN" | "ACT" | "CHECK" | "REPORT" | "POLICY" | "KILL";

export interface TraceEvent {
  ts: string;
  runId: string;
  phase: TracePhase;
  action: string;
  detail: Record<string, unknown>;
}

export class Tracer {
  private file: string;
  readonly runId: string;

  constructor(tracesDir: string, runId?: string) {
    this.runId = runId ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    if (!existsSync(tracesDir)) mkdirSync(tracesDir, { recursive: true });
    this.file = join(tracesDir, `${this.runId}.jsonl`);
  }

  log(phase: TracePhase, action: string, detail: Record<string, unknown> = {}): void {
    const event: TraceEvent = {
      ts: new Date().toISOString(),
      runId: this.runId,
      phase,
      action,
      detail: JSON.parse(redact(JSON.stringify(detail))),
    };
    appendFileSync(this.file, JSON.stringify(event) + "\n");
  }

  get path(): string {
    return this.file;
  }
}
