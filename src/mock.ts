/**
 * mock.ts — mock mode. Serves fixtures captured from the real sandbox repo
 * (Muspinku/pr-guardian-sandbox, 2026-11-27) so judges can run the whole
 * agent in under 15 minutes with no credentials. Write methods record what
 * WOULD have been done instead of calling GitHub.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { GitHubClient, PullRequest, Issue, CheckRun } from "./github.js";
import { authorizeAction, type WriteAction } from "./policy.js";
import { assertNotKilled } from "./killswitch.js";

const HERE = dirname(fileURLToPath(import.meta.url));

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(HERE, "fixtures", name), "utf8")) as T;
}

export class MockGitHub implements GitHubClient {
  readonly wouldDo: string[] = [];

  private guard(action: WriteAction): void {
    assertNotKilled();
    const auth = authorizeAction(action);
    if (!auth.allowed) throw new Error(`Policy denied write action '${action}': ${auth.reason}`);
  }

  async listOpenPRs(_owner: string, _repo: string): Promise<PullRequest[]> {
    return [loadFixture<PullRequest>("pr-1.json"), loadFixture<PullRequest>("pr-2.json")];
  }

  async listOpenIssues(_owner: string, _repo: string): Promise<Issue[]> {
    return [loadFixture<Issue>("issue-3.json")];
  }

  async getCheckRuns(_owner: string, _repo: string, ref: string): Promise<CheckRun[]> {
    if (ref === "pr/ci-failing") {
      return [{ name: "CI", status: "completed", conclusion: "failure" }];
    }
    return [{ name: "CI", status: "completed", conclusion: "success" }];
  }

  async getWorkflowLog(_owner: string, _repo: string, _runId: number): Promise<string> {
    return loadFixture<{ log: string }>("ci-log-pr2.json").log;
  }

  async addLabels(_o: string, _r: string, n: number, labels: string[]): Promise<string> {
    this.guard("add-label");
    const s = `[mock] would add labels ${labels.join(", ")} to #${n}`;
    this.wouldDo.push(s);
    return s;
  }

  async addComment(_o: string, _r: string, n: number, body: string): Promise<string> {
    this.guard("add-pr-comment");
    const s = `[mock] would comment on #${n}: ${body.slice(0, 80)}…`;
    this.wouldDo.push(s);
    return s;
  }

  async addReviewComment(_o: string, _r: string, n: number, path: string, line: number | null, body: string): Promise<string> {
    this.guard("add-review-comment");
    const s = `[mock] would review-comment on #${n} ${path}:${line ?? "?"}: ${body.slice(0, 80)}…`;
    this.wouldDo.push(s);
    return s;
  }

  async requestReviewers(_o: string, _r: string, n: number, reviewers: string[]): Promise<string> {
    this.guard("request-reviewers");
    const s = `[mock] would request reviewers ${reviewers.join(", ")} on #${n}`;
    this.wouldDo.push(s);
    return s;
  }
}
