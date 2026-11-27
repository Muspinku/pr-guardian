/**
 * killswitch.ts — the kill switch. The agent checks it before EVERY action.
 * Engaged by:
 *   - environment variable PR_GUARDIAN_KILL=1
 *   - a `.pr-guardian-stop` file in the working directory (written by
 *     `pr-guardian stop`)
 * Once engaged, the agent finishes its current trace entry, does nothing
 * else, and exits. It never resumes on its own: a human must remove the
 * stop file / unset the variable.
 */
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export const STOP_FILE = ".pr-guardian-stop";

export function isKillSwitchEngaged(cwd: string = process.cwd()): boolean {
  if (process.env.PR_GUARDIAN_KILL === "1") return true;
  return existsSync(join(cwd, STOP_FILE));
}

export function engageKillSwitch(cwd: string = process.cwd()): string {
  const path = join(cwd, STOP_FILE);
  writeFileSync(
    path,
    `PR Guardian kill switch engaged at ${new Date().toISOString()}.\n` +
      `Remove this file (or unset PR_GUARDIAN_KILL) to allow the agent to run again.\n`,
  );
  return path;
}

export function disengageKillSwitch(cwd: string = process.cwd()): boolean {
  const path = join(cwd, STOP_FILE);
  if (existsSync(path)) {
    rmSync(path);
    return true;
  }
  return false;
}

/** Guard helper: throws a KillSwitchError if engaged, so loops stop cleanly. */
export class KillSwitchError extends Error {
  constructor() {
    super("Kill switch engaged — stopping before the next action.");
    this.name = "KillSwitchError";
  }
}

export function assertNotKilled(cwd: string = process.cwd()): void {
  if (isKillSwitchEngaged(cwd)) throw new KillSwitchError();
}
