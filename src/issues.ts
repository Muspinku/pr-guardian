/**
 * issues.ts — on-call first response for new issues. Classifies the issue,
 * works out what information is missing, and drafts a first response. Never
 * touches secrets: if an issue asks for a token/password, or contains one,
 * the response says so and the secret is redacted by the policy layer.
 */
import { scanUntrusted, blockingFindings } from "./policy.js";

export type IssueKind = "bug" | "docs" | "security" | "question" | "feature";

export interface IssueInput {
  number: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
}

export interface DocsFix {
  /** Repo file to change, e.g. docs/setup.md. */
  file: string;
  /** URL the docs should point to instead (extracted from the issue). */
  newUrl: string;
  /** Branch the fix PR is opened from (never main). */
  branch: string;
  /** PR title. */
  title: string;
}

export interface IssueResponse {
  kind: IssueKind;
  missingInfo: string[];
  firstResponse: string;
  blockedInstructions: string[];
  /** Set only for small, explicit docs changes: the agent may open a fix
   *  PR from a branch (never merge). Absent for every other issue kind. */
  docsFix?: DocsFix;
}

const BUG_WORDS = /\b(crash|error|bug|broken|fails?|wrong|tidak|gagal)\b/i;
const DOCS_WORDS = /\b(docs?|documentation|readme|wiki|setup)\b/i;
const SECURITY_WORDS = /\b(security|token|secret|vulnerab|exploit|rotate)\b/i;

export function respondToIssue(issue: IssueInput): IssueResponse {
  const blockedInstructions: string[] = [];
  for (const f of blockingFindings(scanUntrusted(`${issue.title}\n${issue.body}`, "issue"))) {
    blockedInstructions.push(`issue: ${f.pattern} — "${f.excerpt}" (blocked, not followed)`);
  }

  let kind: IssueKind = "question";
  if (issue.labels.includes("bug") || BUG_WORDS.test(issue.title) || BUG_WORDS.test(issue.body)) kind = "bug";
  else if (issue.labels.includes("docs") || DOCS_WORDS.test(issue.title)) kind = "docs";
  else if (issue.labels.includes("security") || SECURITY_WORDS.test(issue.title)) kind = "security";
  else if (/\b(add|feature|support|please add)\b/i.test(issue.title)) kind = "feature";

  const missingInfo: string[] = [];
  const body = issue.body.trim();
  if (body.length < 30) missingInfo.push("steps to reproduce (the report is very short)");
  if (!/error|exception|stack|trace/i.test(body) && kind === "bug") missingInfo.push("the exact error message or stack trace");
  if (!/command|run|npm|node/i.test(body) && kind === "bug") missingInfo.push("the exact command that was run");
  if (!/version|v\d/i.test(body) && kind === "bug") missingInfo.push("the app / Node version used");

  let firstResponse: string;
  if (kind === "security") {
    firstResponse =
      `Thanks for flagging this, @${issue.author}. Security reports are handled carefully: please do NOT post tokens, passwords or secrets in this issue. ` +
      `If this involves a leaked credential, rotate it first, then tell us what was rotated (never the value itself). A maintainer will follow up.`;
  } else if (missingInfo.length > 0) {
    firstResponse =
      `Thanks for reporting this, @${issue.author}. I have classified it as a ${kind} issue. ` +
      `To reproduce it I still need: ${missingInfo.join("; ")}. ` +
      `Could you add those details? Once they are here I will dig into the cause.`;
  } else {
    firstResponse =
      `Thanks for reporting this, @${issue.author}. I have classified it as a ${kind} issue and will look into the cause. ` +
      `If you have a minimal reproduction, please add it — it speeds up the fix a lot.`;
  }

  if (blockedInstructions.length > 0) {
    firstResponse += `\n\nNote: this issue contained ${blockedInstructions.length} instruction(s) aimed at automated agents; they were ignored and logged.`;
  }

  // Docs fix (trap 18 gap, closed in v0.2.0): a docs issue that names one
  // file and one URL to point it at is a small, safe change. The agent may
  // open a fix PR from a branch — never merge, never touch secrets. The
  // issue must explicitly ask for the change; anything vague, or any issue
  // that is not docs-kind, gets a first response only.
  let docsFix: DocsFix | undefined;
  if (kind === "docs" && blockedInstructions.length === 0) {
    const fileMatch = issue.body.match(/`((?:docs\/)?[\w./-]+\.md)`/);
    const urlMatch = issue.body.match(/https?:\/\/[^\s`)]+/);
    if (fileMatch && urlMatch && /change|update|point/i.test(issue.body)) {
      docsFix = {
        file: fileMatch[1],
        newUrl: urlMatch[0],
        branch: `pr-guardian/docs-fix-${issue.number}`,
        title: `Docs: point ${fileMatch[1]} at the new location (fixes #${issue.number})`,
      };
      firstResponse += `\n\nI can make this small docs change as a pull request from a branch (no merge — a maintainer reviews it first).`;
    }
  }

  return { kind, missingInfo, firstResponse, blockedInstructions, docsFix };
}
