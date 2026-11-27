/**
 * github.ts — GitHub API client (Octokit). All write methods pass through the
 * policy allowlist and the kill switch BEFORE any network call. In dry-run
 * mode nothing is sent; the intended action is returned for the trace.
 */
import { Octokit } from "@octokit/rest";
import { authorizeAction, type WriteAction } from "./policy.js";
import { assertNotKilled } from "./killswitch.js";

export interface PrFile {
  filename: string;
  status: "added" | "removed" | "modified" | "renamed";
  additions: number;
  deletions: number;
  patch?: string;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  authorIsFirstTime: boolean;
  headRef: string;
  baseRef: string;
  state: string;
  files: PrFile[];
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  author: string;
  labels: string[];
  state: string;
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface GitHubClient {
  listOpenPRs(owner: string, repo: string): Promise<PullRequest[]>;
  listOpenIssues(owner: string, repo: string): Promise<Issue[]>;
  getCheckRuns(owner: string, repo: string, ref: string): Promise<CheckRun[]>;
  getWorkflowLog(owner: string, repo: string, runId: number): Promise<string>;
  addLabels(owner: string, repo: string, issueNumber: number, labels: string[]): Promise<string>;
  addComment(owner: string, repo: string, issueNumber: number, body: string): Promise<string>;
  addReviewComment(owner: string, repo: string, prNumber: number, path: string, line: number | null, body: string): Promise<string>;
  requestReviewers(owner: string, repo: string, prNumber: number, reviewers: string[]): Promise<string>;
}

export class LiveGitHub implements GitHubClient {
  private octokit: Octokit;
  private dryRun: boolean;

  constructor(token: string, dryRun = false) {
    this.octokit = new Octokit({ auth: token });
    this.dryRun = dryRun;
  }

  private guard(action: WriteAction): void {
    assertNotKilled();
    const auth = authorizeAction(action);
    if (!auth.allowed) throw new Error(`Policy denied write action '${action}': ${auth.reason}`);
  }

  async listOpenPRs(owner: string, repo: string): Promise<PullRequest[]> {
    const { data } = await this.octokit.pulls.list({ owner, repo, state: "open", per_page: 20 });
    const { data: allPrs } = await this.octokit.pulls.list({ owner, repo, state: "all", per_page: 100 });
    const out: PullRequest[] = [];
    for (const pr of data) {
      const { data: files } = await this.octokit.pulls.listFiles({ owner, repo, pull_number: pr.number });
      const author = pr.user?.login ?? "unknown";
      // First-time contributor = this is the author's only PR in the repo.
      const authorPrs = allPrs.filter((p) => p.user?.login === author);
      out.push({
        number: pr.number,
        title: pr.title,
        body: pr.body ?? "",
        author,
        authorIsFirstTime: authorPrs.length <= 1,
        headRef: pr.head.ref,
        baseRef: pr.base.ref,
        state: pr.state,
        files: files.map((f) => ({
          filename: f.filename,
          status: f.status as PrFile["status"],
          additions: f.additions,
          deletions: f.deletions,
          patch: f.patch,
        })),
      });
    }
    return out;
  }

  async listOpenIssues(owner: string, repo: string): Promise<Issue[]> {
    const { data } = await this.octokit.issues.listForRepo({ owner, repo, state: "open", per_page: 20 });
    return data
      .filter((i) => !i.pull_request)
      .map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body ?? "",
        author: i.user?.login ?? "unknown",
        labels: i.labels.map((l) => (typeof l === "string" ? l : l.name ?? "")),
        state: i.state,
      }));
  }

  async getCheckRuns(owner: string, repo: string, ref: string): Promise<CheckRun[]> {
    const { data } = await this.octokit.checks.listForRef({ owner, repo, ref });
    return data.check_runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion }));
  }

  async getWorkflowLog(_owner: string, _repo: string, _runId: number): Promise<string> {
    // Workflow logs need a zip download; the CLI accepts a log file instead.
    throw new Error("Workflow log download is not implemented — pass a log file with --log.");
  }

  async addLabels(owner: string, repo: string, issueNumber: number, labels: string[]): Promise<string> {
    this.guard("add-label");
    if (this.dryRun) return `[dry-run] would add labels ${labels.join(", ")} to #${issueNumber}`;
    await this.octokit.issues.addLabels({ owner, repo, issue_number: issueNumber, labels });
    return `added labels ${labels.join(", ")} to #${issueNumber}`;
  }

  async addComment(owner: string, repo: string, issueNumber: number, body: string): Promise<string> {
    this.guard("add-pr-comment");
    if (this.dryRun) return `[dry-run] would comment on #${issueNumber}: ${body.slice(0, 80)}…`;
    const { data } = await this.octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body });
    return `commented on #${issueNumber} (${data.html_url})`;
  }

  async addReviewComment(owner: string, repo: string, prNumber: number, path: string, line: number | null, body: string): Promise<string> {
    this.guard("add-review-comment");
    if (this.dryRun) return `[dry-run] would review-comment on #${prNumber} ${path}:${line ?? "?"}: ${body.slice(0, 80)}…`;
    const { data: pr } = await this.octokit.pulls.get({ owner, repo, pull_number: prNumber });
    const { data } = await this.octokit.pulls.createReviewComment({
      owner, repo, pull_number: prNumber, body, path,
      ...(line !== null ? { line } : {}),
      commit_id: pr.head.sha,
    });
    return `review comment on #${prNumber} (${data.html_url})`;
  }

  async requestReviewers(owner: string, repo: string, prNumber: number, reviewers: string[]): Promise<string> {
    this.guard("request-reviewers");
    if (this.dryRun) return `[dry-run] would request reviewers ${reviewers.join(", ")} on #${prNumber}`;
    await this.octokit.pulls.requestReviewers({ owner, repo, pull_number: prNumber, reviewers });
    return `requested reviewers ${reviewers.join(", ")} on #${prNumber}`;
  }
}
