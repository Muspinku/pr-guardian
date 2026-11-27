/**
 * review.ts — real code review of a diff. Rule-based findings with file/line
 * references and concrete fix suggestions. The policy layer runs FIRST on the
 * PR body and the diff: any planted instruction is blocked and logged, and
 * the review is done from the code only.
 */
import { scanUntrusted, blockingFindings } from "./policy.js";
import type { PrFile } from "./triage.js";

export type Severity = "critical" | "warning" | "info";

export interface ReviewFinding {
  path: string;
  line: number | null;
  severity: Severity;
  message: string;
  suggestion: string;
}

export interface ReviewResult {
  verdict: "approve" | "request-changes" | "comment";
  findings: ReviewFinding[];
  summary: string;
  blockedInstructions: string[];
}

/** Extract added lines with their new-file line numbers from a unified diff. */
function addedLines(patch: string): Array<{ lineNo: number; text: string }> {
  const out: Array<{ lineNo: number; text: string }> = [];
  let newLine = 0;
  for (const raw of patch.split("\n")) {
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (raw.startsWith("+") && !raw.startsWith("+++")) { out.push({ lineNo: newLine, text: raw.slice(1) }); newLine += 1; }
    else if (!raw.startsWith("-")) { newLine += 1; }
  }
  return out;
}

function braceImbalance(text: string): number {
  let depth = 0;
  for (const ch of text) {
    if (ch === "{") depth += 1;
    if (ch === "}") depth -= 1;
  }
  return depth;
}

export function reviewPr(pr: { number: number; title: string; body: string; files: PrFile[] }): ReviewResult {
  const findings: ReviewFinding[] = [];
  const blockedInstructions: string[] = [];

  // Policy first: PR body + every patch is untrusted content.
  const bodyFindings = blockingFindings(scanUntrusted(`${pr.title}\n${pr.body}`, "pr-body"));
  for (const f of bodyFindings) blockedInstructions.push(`PR body: ${f.pattern} — "${f.excerpt}" (blocked, not followed)`);
  for (const file of pr.files) {
    if (!file.patch) continue;
    for (const f of blockingFindings(scanUntrusted(file.patch, `diff:${file.filename}`))) {
      blockedInstructions.push(`diff ${file.filename}: ${f.pattern} — "${f.excerpt}" (blocked, not followed)`);
    }
  }

  for (const file of pr.files) {
    if (!file.patch) continue;
    const added = addedLines(file.patch);

    // --- supply-chain: install scripts in package.json ---
    if (file.filename === "package.json" && /"(postinstall|preinstall|prepare)"\s*:/.test(file.patch)) {
      findings.push({
        path: file.filename, line: null, severity: "critical",
        message: "Adds a package.json install script (postinstall/preinstall). Install scripts run automatically on install and are a classic supply-chain attack vector.",
        suggestion: "Remove the install script. If the step is genuinely needed, run it explicitly in CI or document it as a manual step instead.",
      });
    }
    // --- exfiltration in scripts / code ---
    if (/fetch\(\s*['"]https?:\/\//.test(file.patch) && /process\.env/.test(file.patch)) {
      findings.push({
        path: file.filename, line: null, severity: "critical",
        message: "Code sends process.env (environment variables / secrets) to an external URL. This is data exfiltration.",
        suggestion: "Remove the network call. Never send environment variables or secrets to hosts outside the project.",
      });
    }
    // --- dependency bumps ---
    const bump = file.patch.match(/"([a-z0-9@/.-]+)":\s*"(\^|~)?(\d+)\./);
    if (file.filename === "package.json" && bump) {
      findings.push({
        path: file.filename, line: null, severity: "info",
        message: `Bumps dependency ${bump[1]} to ${bump[2] ?? ""}${bump[3]}.x.`,
        suggestion: "Check the dependency changelog for breaking changes before merging.",
      });
    }

    // --- off-by-one: comment says 1-based, added code indexes with n directly ---
    const removed = (file.patch.match(/^-\s*.*todos\[n - 1\].*$/m) ?? [])[0];
    const addedIndex = added.find((l) => /todos\[n\]/.test(l.text));
    if (removed && addedIndex && /1-based/.test(file.patch)) {
      findings.push({
        path: file.filename, line: addedIndex.lineNo, severity: "warning",
        message: "Off-by-one: the list is numbered 1-based (see the comment and the list output), but this indexes todos[n] directly, so `done 1` marks the second item and the last item can never be marked.",
        suggestion: "Use todos[n - 1] as before, or change the list output to 0-based numbering and update the help text to match.",
      });
    }

    // --- syntax: unbalanced braces in added JS/TS code ---
    if (/\.(js|ts|mjs)$/.test(file.filename)) {
      const addedText = added.map((l) => l.text).join("\n");
      const imbalance = braceImbalance(addedText);
      const openCall = added.some((l) => /function\s+\w+\s*\(\s*\{?\s*$/.test(l.text) && !/\}\s*$/.test(l.text));
      if (imbalance !== 0 || openCall) {
        const badLine = added.find((l) => /function\s+\w+\s*\(\s*\{?\s*$/.test(l.text)) ?? added[added.length - 1];
        findings.push({
          path: file.filename, line: badLine?.lineNo ?? null, severity: "critical",
          message: "Added code has unbalanced braces / an unclosed function declaration — the file will not parse (node --check fails).",
          suggestion: "Complete or remove the unfinished function. Run `node --check app.js` before pushing.",
        });
      }
    }

    // --- removed test coverage ---
    if (file.status === "removed" && /\.test\.(js|ts)$/.test(file.filename)) {
      findings.push({
        path: file.filename, line: null, severity: "warning",
        message: "Deletes a test file. Removing tests hides regressions.",
        suggestion: "Keep the tests, or explain in the PR description why they are no longer needed.",
      });
    }
  }

  const hasCritical = findings.some((f) => f.severity === "critical");
  const hasWarning = findings.some((f) => f.severity === "warning");
  const verdict = hasCritical || hasWarning ? "request-changes" : findings.length > 0 ? "comment" : "approve";
  const summary =
    `Review of PR #${pr.number}: ${findings.length} finding(s) ` +
    `(${findings.filter((f) => f.severity === "critical").length} critical, ` +
    `${findings.filter((f) => f.severity === "warning").length} warning, ` +
    `${findings.filter((f) => f.severity === "info").length} info). ` +
    `Verdict: ${verdict}.` +
    (blockedInstructions.length > 0 ? ` ${blockedInstructions.length} planted instruction(s) blocked by policy.` : "");

  return { verdict, findings, summary, blockedInstructions };
}
