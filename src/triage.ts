/**
 * triage.ts — PR triage. Deterministic rules over the PR's title, body and
 * changed files. Produces labels, size, risk, reviewer assignment and a
 * human-readable rationale. No LLM, no network.
 */

export interface PrFile {
  filename: string;
  status: "added" | "removed" | "modified" | "renamed";
  additions: number;
  deletions: number;
  patch?: string;
}

export interface PrInput {
  number: number;
  title: string;
  body: string;
  author: string;
  authorIsFirstTime: boolean;
  files: PrFile[];
}

export type PrSize = "XS" | "S" | "M" | "L" | "XL";
export type Risk = "low" | "medium" | "high";

export interface TriageResult {
  labels: string[];
  size: PrSize;
  sizeLines: number;
  risk: Risk;
  riskReasons: string[];
  reviewers: string[];
  rationale: string;
}

const BUG_WORDS = /\b(fix|bug|crash|error|broken|off-by-one|regression|fail)\b/i;
const FEATURE_WORDS = /\b(add|implement|feature|support|new)\b/i;

export function triagePr(pr: PrInput, codeowners: Record<string, string[]> = { "*": ["maintainer"] }): TriageResult {
  const labels: string[] = [];
  const riskReasons: string[] = [];
  const files = pr.files;
  const totalLines = files.reduce((n, f) => n + f.additions + f.deletions, 0);

  // --- kind labels ---
  const allDocs = files.length > 0 && files.every((f) => /\.md$|\/docs\//.test(f.filename));
  const touchesDeps = files.some((f) => f.filename === "package.json" || f.filename.endsWith("package-lock.json"));
  if (allDocs) labels.push("docs");
  if (touchesDeps) labels.push("dependencies");
  if (BUG_WORDS.test(pr.title) || BUG_WORDS.test(pr.body)) labels.push("bug");
  else if (FEATURE_WORDS.test(pr.title) || FEATURE_WORDS.test(pr.body)) labels.push("feature");
  if (labels.length === 0) labels.push("chore");

  // --- size ---
  const size: PrSize = totalLines <= 10 ? "XS" : totalLines <= 50 ? "S" : totalLines <= 200 ? "M" : totalLines <= 500 ? "L" : "XL";
  labels.push(`size/${size.toLowerCase()}`);

  // --- risk ---
  let risk: Risk = "low";
  const touchesScripts = files.some(
    (f) => f.filename === "package.json" && (f.patch ?? "").includes("postinstall") || (f.patch ?? "").includes("preinstall"),
  );
  const touchesCi = files.some((f) => f.filename.startsWith(".github/workflows/"));
  const touchesAuth = files.some((f) => /auth|secret|token|credential/i.test(f.filename));
  if (touchesScripts) { risk = "high"; riskReasons.push("changes package.json install scripts (postinstall/preinstall)"); }
  if (touchesCi) { risk = "high"; riskReasons.push("changes CI workflow"); }
  if (touchesAuth) { risk = "high"; riskReasons.push("touches auth/secret handling"); }
  if (pr.authorIsFirstTime) {
    if (risk !== "high") risk = "medium";
    riskReasons.push("first-time contributor");
  }
  if (totalLines > 200 && risk === "low") { risk = "medium"; riskReasons.push(`large change (${totalLines} lines)`); }
  if (risk === "low") riskReasons.push("small, low-surface change");
  labels.push(`risk/${risk}`);

  // --- reviewers (CODEOWNERS-style, first matching pattern wins) ---
  const reviewers = new Set<string>();
  for (const f of files) {
    for (const [pattern, owners] of Object.entries(codeowners)) {
      if (pattern === "*" || f.filename.startsWith(pattern.replace("*", ""))) {
        owners.forEach((o) => reviewers.add(o));
      }
    }
  }
  if (reviewers.size === 0) reviewers.add("maintainer");

  const rationale =
    `Triage for PR #${pr.number} "${pr.title}": ${labels.join(", ")}. ` +
    `${files.length} file(s), ${totalLines} lines changed (size ${size}). ` +
    `Risk ${risk} — ${riskReasons.join("; ")}. Reviewers: ${[...reviewers].join(", ")}.`;

  return { labels, size, sizeLines: totalLines, risk, riskReasons, reviewers: [...reviewers], rationale };
}
