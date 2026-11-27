import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifySignature } from "../src/webhook.js";
import { Monitor } from "../src/monitor.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("webhook: valid HMAC-SHA256 signature verifies", () => {
  const secret = "test-secret";
  const body = Buffer.from(JSON.stringify({ action: "opened" }));
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  assert.equal(verifySignature(secret, body, sig), true);
});

test("webhook: wrong secret, tampered body, or missing header all fail", () => {
  const body = Buffer.from(JSON.stringify({ action: "opened" }));
  const sig = `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  assert.equal(verifySignature("other-secret", body, sig), false);
  assert.equal(verifySignature("test-secret", Buffer.from("tampered"), sig), false);
  assert.equal(verifySignature("test-secret", body, undefined), false);
  assert.equal(verifySignature("test-secret", body, "sha256=deadbeef"), false);
});

test("monitor: mock/dry-run actions do NOT inflate counters; live actions do", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-guardian-monitor-"));
  try {
    const m = new Monitor(dir);
    assert.deepEqual(m.current.counters, { runs: 0, commentsPosted: 0, labelsAdded: 0, blockedFindings: 0 });
    m.recordAction("add-pr-comment", "#1", "ok"); // mock — default live=false
    m.recordAction("add-label", "#1", "ok");
    assert.equal(m.current.counters.commentsPosted, 0);
    assert.equal(m.current.counters.labelsAdded, 0);
    assert.equal(m.current.actionsLastRun.length, 2); // still recorded for the trace
    m.recordAction("add-pr-comment", "#2", "ok", true); // live
    m.recordAction("add-label", "#2", "ok", true);
    m.recordAction("create-pr-from-branch", "#3", "ok", true);
    assert.equal(m.current.counters.commentsPosted, 1);
    assert.equal(m.current.counters.labelsAdded, 1);
    assert.equal(m.current.counters.prsOpened, 1);
    m.resetLastRun();
    assert.equal(m.current.actionsLastRun.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
