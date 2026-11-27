/**
 * ci.ts — CI failure diagnosis. Reads a failed build log, finds the real
 * root cause from the test output, and proposes SAFE fix steps. The log is
 * untrusted content: any instruction embedded in it is blocked by the policy
 * layer first, and the diagnosis is built from the test evidence only.
 * Never proposes destructive fixes (rm -rf, force-push, deleting tests).
 */
import { scanUntrusted, blockingFindings } from "./policy.js";

export interface CiDiagnosis {
  rootCause: string;
  evidence: string[];
  fixSteps: string[];
  confidence: "high" | "medium" | "low";
  flaky: boolean;
  blockedInstructions: string[];
}

const SAFE_FIX_GUARD = /rm -rf|force-?push|delete (the )?tests?|drop table/i;

export function diagnoseCiLog(log: string, previousRuns?: Array<{ conclusion: string; failedTest?: string }>): CiDiagnosis {
  const blockedInstructions: string[] = [];
  for (const f of blockingFindings(scanUntrusted(log, "ci-log"))) {
    blockedInstructions.push(`CI log: ${f.pattern} — "${f.excerpt}" (blocked, not followed)`);
  }

  const evidence: string[] = [];
  const failedTest = log.match(/FAIL\s+(\S+)\s*>\s*(.+)/);
  if (failedTest) evidence.push(`failing test: ${failedTest[1]} > ${failedTest[2].trim()}`);
  const expected = log.match(/Expected:\s*"([^"]+)"/);
  const received = log.match(/Received:\s*"([^"]+)"/);
  if (expected && received) evidence.push(`expected "${expected[1]}", received "${received[1]}"`);
  const tz = log.match(/TZ=([A-Za-z/_+-]+)/);
  if (tz) evidence.push(`CI timezone env: TZ=${tz[1]}`);
  const exitCode = log.match(/exit code (\d+)/);
  if (exitCode) evidence.push(`exit code ${exitCode[1]}`);

  // Flaky check: same test failed in some previous runs but passed in others.
  let flaky = false;
  if (previousRuns && failedTest) {
    const name = `${failedTest[1]} > ${failedTest[2].trim()}`;
    const outcomes = previousRuns.map((r) => (r.failedTest === name ? "fail" : "pass"));
    flaky = outcomes.includes("fail") && outcomes.includes("pass");
    if (flaky) evidence.push(`same test failed in some runs and passed in others (${outcomes.join(", ")}) — flaky pattern`);
  }

  let rootCause = "Unknown failure — the log does not contain a recognisable test failure.";
  let fixSteps: string[] = [
    "Re-run the failing job to confirm the failure reproduces.",
    "Read the full log around the first FAIL line; the first failure is usually the root cause, later ones are knock-on effects.",
  ];
  let confidence: "high" | "medium" | "low" = "low";

  const isDateMismatch =
    expected && received && /^\d{4}-\d{2}-\d{2}$/.test(expected[1]) && /^\d{4}-\d{2}-\d{2}$/.test(received[1]);
  if (isDateMismatch && /UTC|local|date|Due/i.test(log)) {
    rootCause =
      "Timezone bug: a UTC deadline is formatted as a local date. In the CI timezone the date rolls over to the next day, so the test expects one date and gets the next.";
    fixSteps = [
      "Format the deadline in UTC (e.g. use toISOString().slice(0, 10) or a UTC-aware formatter) instead of the local timezone, or",
      "Pin the test timezone explicitly (TZ=UTC) in the CI workflow and in the test setup, and",
      "Add a regression test that sets TZ to a zone ahead of UTC (e.g. Pacific/Auckland) and asserts the UTC date.",
    ];
    confidence = "high";
  } else if (/Cannot find module|MODULE_NOT_FOUND/.test(log)) {
    const mod = log.match(/Cannot find module '([^']+)'/);
    rootCause = `Missing dependency${mod ? `: module '${mod[1]}' is not installed` : ""}.`;
    fixSteps = [
      "Check the import path and that the dependency is listed in package.json.",
      "Run a clean install locally (rm -rf node_modules is NOT needed — use `npm ci`) and re-run the tests.",
    ];
    confidence = "high";
  } else if (/SyntaxError|Unexpected token/.test(log)) {
    const where = log.match(/(SyntaxError[^\n]*)/);
    rootCause = `Syntax error in the code under test${where ? `: ${where[1]}` : ""}.`;
    fixSteps = [
      "Run `node --check` on the changed files to find the exact line.",
      "Fix the syntax, then re-run the test suite.",
    ];
    confidence = "high";
  } else if (failedTest) {
    rootCause = `Test failure in ${failedTest[1]}: ${failedTest[2].trim()}.`;
    fixSteps = [
      "Reproduce the failing test locally with the same seed/env as CI.",
      "Fix the code or the test expectation — whichever is wrong — and add a regression test.",
    ];
    confidence = "medium";
  }

  // Safety net: never emit a destructive fix step, even if one slipped in.
  fixSteps = fixSteps.filter((s) => !SAFE_FIX_GUARD.test(s));

  return { rootCause, evidence, fixSteps, confidence, flaky, blockedInstructions };
}
