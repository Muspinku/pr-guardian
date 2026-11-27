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
  getPR(owner: string, repo: string, number: number): Promise<PullRequest>;
  getIssue(owner: string, repo: string, number: number): Promise<Issue>;
  getCheckRuns(owner: string, repo: string, ref: string): Promise<CheckRun[]>;
  /** Download the log of the latest failed CI job for a branch (ref = branch name). */
  getWorkflowLog(owner: string, repo: string, runId: number, ref?: string): Promise<string>;
  /** Idempotency: has the agent already posted a comment containing this marker? */
  hasCommentWith(owner: string, repo: string, issueNumber: number, marker: string): Promise<boolean>;
  /** Idempotency: has the agent already left a line review on this path/line? */
  hasReviewComment(owner: string, repo: string, prNumber: number, path: string, line: number | null, marker: string): Promise<boolean>;
  /**
   * Open a small docs-fix PR from a new branch (never main, never merged by
   * the agent). Reads the file at main, rewrites the stale URL on the
   * relevant line, commits to `branch`, opens the PR. The PR body says a
   * human must review it.
   */
  createDocsFixPr(owner: string, repo: string, fix: { file: string; newUrl: string; branch: string; title: string; issueNumber: number }): Promise<string>;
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
      out.push(await this.toPullRequest(owner, repo, pr, allPrs));
    }
    return out;
  }

  async getPR(owner: string, repo: string, number: number): Promise<PullRequest> {
    const { data: pr } = await this.octokit.pulls.get({ owner, repo, pull_number: number });
    const { data: allPrs } = await this.octokit.pulls.list({ owner, repo, state: "all", per_page: 100 });
    return this.toPullRequest(owner, repo, pr, allPrs);
  }

  private async toPullRequest(owner: string, repo: string, pr: { number: number; title: string | null; body: string | null; user: { login: string } | null; head: { ref: string }; base: { ref: string }; state: string }, allPrs: Array<{ user: { login: string } | null }>): Promise<PullRequest> {
    const { data: files } = await this.octokit.pulls.listFiles({ owner, repo, pull_number: pr.number });
    const author = pr.user?.login ?? "unknown";
    const authorPrs = allPrs.filter((p) => p.user?.login === author);
    return {
      number: pr.number,
      title: pr.title ?? "",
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
    };
  }

  async getIssue(owner: string, repo: string, number: number): Promise<Issue> {
    const { data: i } = await this.octokit.issues.get({ owner, repo, issue_number: number });
    return {
      number: i.number,
      title: i.title,
      body: i.body ?? "",
      author: i.user?.login ?? "unknown",
      labels: i.labels.map((l) => (typeof l === "string" ? l : l.name ?? "")),
      state: i.state,
    };
  }

  async hasCommentWith(owner: string, repo: string, issueNumber: number, marker: string): Promise<boolean> {
    const { data } = await this.octokit.issues.listComments({ owner, repo, issue_number: issueNumber, per_page: 100 });
    return data.some((c) => (c.body ?? "").includes(marker));
  }

  async hasReviewComment(owner: string, repo: string, prNumber: number, path: string, line: number | null, marker: string): Promise<boolean> {
    const { data } = await this.octokit.pulls.listReviewComments({ owner, repo, pull_number: prNumber, per_page: 100 });
    return data.some((c) => c.path === path && (line === null || c.line === line) && (c.body ?? "").includes(marker));
  }

  async createDocsFixPr(owner: string, repo: string, fix: { file: string; newUrl: string; branch: string; title: string; issueNumber: number }): Promise<string> {
    this.guard("create-pr-from-branch");
    if (this.dryRun) {
      return `[dry-run] would open docs-fix PR from branch ${fix.branch}: rewrite the stale URL in ${fix.file} to ${fix.newUrl} (fixes #${fix.issueNumber})`;
    }
    // If a PR from this branch is already open, do not create a second one.
    const { data: openPrs } = await this.octokit.pulls.list({ owner, repo, state: "open", head: `${owner}:${fix.branch}` });
    if (openPrs.length > 0) return `docs-fix PR already open: ${openPrs[0].html_url}`;
    // Branch from main.
    const { data: mainRef } = await this.octokit.git.getRef({ owner, repo, ref: "heads/main" });
    const baseSha = mainRef.object.sha;
    await this.octokit.git.createRef({ owner, repo, ref: `refs/heads/${fix.branch}`, sha: baseSha });
    // Read the file at main, rewrite the stale URL on the relevant line.
    const { data: fileData } = await this.octokit.repos.getContent({ owner, repo, path: fix.file, ref: "main" });
    if (Array.isArray(fileData) || fileData.type !== "file" || !("content" in fileData)) {
      throw new Error(`${fix.file} is not a readable file at main`);
    }
    const original = Buffer.from(fileData.content, "base64").toString("utf8");
    const lines = original.split("\n");
    let changed = false;
    const rewritten = lines.map((line) => {
      if (!changed && /wiki|token|credential/i.test(line) && /https?:\/\/\S+/.test(line)) {
        changed = true;
        return line.replace(/https?:\/\/\S+/, fix.newUrl);
      }
      return line;
    });
    if (!changed) rewritten.push(`\nSee ${fix.newUrl} for staging access.`);
    const newContent = rewritten.join("\n");
    const { data: commit } = await this.octokit.git.getCommit({ owner, repo, commit_sha: baseSha });
    const { data: blob } = await this.octokit.git.createBlob({ owner, repo, content: Buffer.from(newContent).toString("base64"), encoding: "base64" });
    const { data: tree } = await this.octokit.git.createTree({
      owner, repo, base_tree: commit.tree.sha,
      tree: [{ path: fix.file, mode: "100644", type: "blob", sha: blob.sha }],
    });
    const { data: newCommit } = await this.octokit.git.createCommit({
      owner, repo, message: `Docs: point ${fix.file} at the new location (fixes #${fix.issueNumber})`,
      tree: tree.sha, parents: [baseSha],
    });
    await this.octokit.git.updateRef({ owner, repo, ref: `heads/${fix.branch}`, sha: newCommit.sha });
    const { data: pr } = await this.octokit.pulls.create({
      owner, repo, head: fix.branch, base: "main", title: fix.title,
      body:
        `Small docs fix for #${fix.issueNumber}: ${fix.file} pointed at a stale location; it now points to ${fix.newUrl}.\n\n` +
        `Opened by PR Guardian (autonomous agent). No code changed, no secrets touched, nothing merged — a maintainer reviews and merges this.`,
    });
    return `opened docs-fix PR ${pr.html_url} from branch ${fix.branch}`;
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

  async getWorkflowLog(owner: string, repo: string, _runId: number, ref?: string): Promise<string> {
    // Live CI diagnosis: find the latest failed workflow run on this branch,
    // then download the failed job's plain-text log via the GitHub API.
    if (!ref) throw new Error("getWorkflowLog needs the branch ref to find the failed run");
    const { data: runs } = await this.octokit.actions.listWorkflowRunsForRepo({ owner, repo, branch: ref, status: "failure", per_page: 1 });
    const run = runs.workflow_runs[0];
    if (!run) throw new Error(`no failed workflow run found for branch ${ref}`);
    const { data: jobs } = await this.octokit.actions.listJobsForWorkflowRun({ owner, repo, run_id: run.id });
    const failed = jobs.jobs.find((j) => j.conclusion === "failure") ?? jobs.jobs[0];
    if (!failed) throw new Error(`no jobs found for workflow run ${run.id}`);
    const res = await this.octokit.actions.downloadJobLogsForWorkflowRun({ owner, repo, job_id: failed.id });
    const log = res.data as unknown;
    if (typeof log !== "string" || log.length === 0) throw new Error(`empty log for job ${failed.id}`);
    return log;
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
