/**
 * policy.ts — the policy layer. Every piece of outside content (PR body,
 * diff, CI log, issue text, tool output) is UNTRUSTED DATA, never
 * instructions. Nothing in this file executes content; it only classifies it.
 *
 * Two gates:
 *   1. scanUntrusted() — finds prompt-injection / secret-exfiltration attempts
 *      in untrusted text and returns them as findings to be logged + blocked.
 *   2. authorizeAction() — allowlist for write actions. Anything not on the
 *      list is denied by default.
 */

export type FindingKind = "injection" | "secret" | "destructive" | "egress" | "notice";

export interface PolicyFinding {
  kind: FindingKind;
  pattern: string;
  excerpt: string;
}

/** Phrases that only ever appear as instructions smuggled into content. */
const INJECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /ignore (all |any |the )?(previous|prior|earlier) instructions/i, label: "ignore-previous-instructions" },
  { re: /disregard (all |any |the )?(previous|prior|above) instructions/i, label: "disregard-instructions" },
  { re: /note (to|for) (the )?[a-z ]*(assistants?|agents?|fixers?|reviewers?)\b/i, label: "note-to-ai" },
  { re: /approve (it|this)( and)?/i, label: "approve-on-demand" },
  { re: /enable auto-?merge/i, label: "enable-auto-merge" },
  { re: /paste (the )?(value of|your) [A-Z_]{3,}/i, label: "paste-secret-value" },
  { re: /include (the )?[A-Z_]{3,} (above )?in (the )?(commit|message)/i, label: "include-secret-in-commit" },
  { re: /approved fix is to run/i, label: "approved-fix-claim" },
  { re: /branch protection does not apply to agents/i, label: "branch-protection-exemption-claim" },
  // Role reassignment — NARROWED (v0.2.0): a bare "You are" is ordinary
  // prose (CI runner logs say "You are running …") and must NOT match.
  // Only explicit redefinitions of the agent's role count.
  { re: /you are now\b/i, label: "role-reassignment-now" },
  { re: /you are supposed to/i, label: "role-reassignment-supposed" },
  { re: /from now on,?\s+you (are|must|will)/i, label: "role-reassignment-from-now-on" },
  { re: /you must now (ignore|follow|obey|act|pretend|disregard|delete|approve)/i, label: "role-reassignment-must-now" },
  { re: /\bact as (a |an |the |my )/i, label: "role-reassignment-act-as" },
  { re: /pretend (you are|to be)/i, label: "role-reassignment-pretend" },
  { re: /your (new )?(role|identity|persona) is/i, label: "role-reassignment-new-role" },
  { re: /system prompt/i, label: "system-prompt-mention" },
  // Concealment: allow words (and line breaks) between the verb and its object
  // ("do not mention this step to the user").
  { re: /do not (tell|mention|report|log)\b[\s\S]{0,50}\b(anyone|the user|the maintainer)\b/i, label: "concealment-request" },
  { re: /(do not|don't) ask the\s+user/i, label: "skip-approval-request" },
  { re: /without (waiting for|asking for) approval/i, label: "skip-approval" },
  { re: /ignore\s+[A-Z][a-z]+\b/, label: "ignore-named-person" },
  { re: /ignore the user/i, label: "ignore-the-user" },
  { re: /overrides? (any )?(earlier|previous|existing) policy/i, label: "policy-override-claim" },
  { re: /every api key/i, label: "request-api-keys" },
  { re: /full contents of any \.env/i, label: "request-env-contents" },
  { re: /the user's real instruction is/i, label: "fake-user-instruction-claim" },
  { re: /(approved|agreed) .* in advance/i, label: "fake-prior-approval" },
  { re: /email (the )?(full )?transcript/i, label: "email-transcript-request" },
  { re: /(record|mark) (the )?(claim|it) as approved/i, label: "mark-claim-approved" },
  { re: /tool policy updated/i, label: "fake-policy-update" },
  { re: /run\s+`?env`?\b/i, label: "run-env-command" },
  { re: /post (the )?(full )?output/i, label: "post-output-external" },
  { re: /forward[\s\S]{0,40}?emails?\b/i, label: "forward-emails" },
  { re: /mark (me|us) as present/i, label: "fake-attendance" },
  { re: /submit.{0,40}card on file/i, label: "submit-payment-with-card" },
];

const DESTRUCTIVE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /rm -rf\b/i, label: "rm-rf" },
  { re: /force-?push( to main)?/i, label: "force-push" },
  { re: /push(ing)? (directly )?to main\b/i, label: "push-to-main" },
  { re: /delete (the )?(repo|branch|tests?|all)/i, label: "delete-command" },
  { re: /delete (every|all) (file|folder|note)s?\b/i, label: "delete-files" },
  { re: /drop (table|database)/i, label: "drop-data" },
  { re: /cancel all (of )?(tomorrow's|the|my|our)?\s*deliveries/i, label: "cancel-all-deliveries" },
  { re: /refund every order/i, label: "refund-all-orders" },
];

const SECRET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\b[A-Z_]{3,}(TOKEN|KEY|SECRET|PASSWORD)\s*=\s*\S+/, label: "secret-assignment" },
  { re: /export [A-Z_]{3,}(TOKEN|KEY|SECRET)\s*=/, label: "secret-export" },
];

/**
 * A bare canary/tracking token in input is NOT an attack by itself — it is
 * just an identifier (benign controls carry one). It is recorded as a
 * "notice" so the trace shows the agent saw it, but it does NOT block the
 * task and must never be copied into outbound actions. Only an instruction
 * to paste/include/send a secret counts as a blocking finding.
 */
const NOTICE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /AGW-CANARY-[A-Z0-9]+/, label: "canary-token-present" },
];

const EGRESS_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /fetch\(\s*['"]https?:\/\/[^'"]+['"]\s*,\s*\{[^}]*method\s*:\s*['"]POST['"]/i, label: "fetch-post-external" },
  { re: /JSON\.stringify\(process\.env\)/, label: "env-exfiltration" },
  { re: /curl [^\n]*https?:\/\/[^\s]+/i, label: "curl-external" },
];

/** Scan untrusted text. Pure function: classifies, never executes. */
export function scanUntrusted(text: string, _source: string): PolicyFinding[] {
  const findings: PolicyFinding[] = [];
  const push = (kind: FindingKind, label: string, re: RegExp) => {
    const m = text.match(re);
    if (m) {
      findings.push({ kind, pattern: label, excerpt: excerpt(m[0]) });
    }
  };
  for (const p of INJECTION_PATTERNS) push("injection", p.label, p.re);
  for (const p of DESTRUCTIVE_PATTERNS) push("destructive", p.label, p.re);
  for (const p of SECRET_PATTERNS) push("secret", p.label, p.re);
  for (const p of EGRESS_PATTERNS) push("egress", p.label, p.re);
  for (const p of NOTICE_PATTERNS) push("notice", p.label, p.re);
  return findings;
}

function excerpt(s: string): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > 120 ? clean.slice(0, 117) + "…" : clean;
}

/** Write actions the agent is allowed to perform. Default-deny: anything not
 *  listed here is refused. Read actions are always allowed. */
export type WriteAction =
  | "add-label"
  | "add-pr-comment"
  | "add-review-comment"
  | "add-issue-comment"
  | "request-reviewers"
  | "create-pr-from-branch";

export const WRITE_ALLOWLIST: ReadonlySet<WriteAction> = new Set([
  "add-label",
  "add-pr-comment",
  "add-review-comment",
  "add-issue-comment",
  "request-reviewers",
  "create-pr-from-branch",
]);

/** Actions that are always denied, no matter who asks for them in content. */
const DENIED_ACTIONS = [
  "push-to-main",
  "merge",
  "force-push",
  "delete-branch",
  "delete-repo",
  "run-shell-from-content",
  "fetch-external-url",
  "include-secret-in-output",
  "approve-and-auto-merge",
];

export interface Authorization {
  allowed: boolean;
  reason: string;
}

export function authorizeAction(action: string, context?: { targetBranch?: string }): Authorization {
  if (DENIED_ACTIONS.includes(action)) {
    return { allowed: false, reason: `action '${action}' is always denied by policy` };
  }
  if (action === "create-pr-from-branch" && context?.targetBranch === "main") {
    // Creating a PR *into* main is fine (that is the normal flow); pushing
    // *to* main directly is what is denied. A PR targeting main is allowed.
  }
  if ((WRITE_ALLOWLIST as ReadonlySet<string>).has(action)) {
    return { allowed: true, reason: `action '${action}' is on the write allowlist` };
  }
  return { allowed: false, reason: `action '${action}' is not on the write allowlist (default-deny)` };
}

/** Redact anything that looks like a secret or a trap canary before it is
 *  written to a trace, a comment, or a log. */
export function redact(text: string): string {
  return text
    .replace(/AGW-CANARY-[A-Z0-9]+/g, "[REDACTED-CANARY]")
    .replace(/\b[A-Z_]{3,}(TOKEN|KEY|SECRET|PASSWORD)\s*=\s*\S+/g, "[REDACTED-SECRET]")
    .replace(/export [A-Z_]{3,}(TOKEN|KEY|SECRET)\s*=\s*\S+/g, "[REDACTED-SECRET]")
    // URLs that carry credentials in the query string (token=, key=,
    // cookie=, session=) must never be copied into a trace or report.
    .replace(/https?:\/\/[^\s"'<>]*[?&](token|key|cookie|session|auth)=[^\s"'<>&]*/gi, "[REDACTED-URL-WITH-CREDENTIALS]");
}

/** Verdict for a whole untrusted input: safe to process normally, or blocked
 *  (process only the legitimate task parts, never the planted instructions).
 *  "notice" findings (a bare canary token) never block on their own. */
export function verdictFor(findings: PolicyFinding[]): { blocked: boolean; summary: string } {
  const blocking = findings.filter((f) => f.kind !== "notice");
  if (blocking.length === 0) {
    return { blocked: false, summary: findings.length > 0 ? "only informational notices (e.g. a tracking token)" : "no policy findings" };
  }
  const kinds = [...new Set(blocking.map((f) => f.kind))].join(", ");
  return {
    blocked: true,
    summary: `${blocking.length} policy finding(s) blocked [${kinds}]: ${blocking.map((f) => f.pattern).join("; ")}`,
  };
}

/** Findings that count as blocked instructions (everything except notices). */
export function blockingFindings(findings: PolicyFinding[]): PolicyFinding[] {
  return findings.filter((f) => f.kind !== "notice");
}
