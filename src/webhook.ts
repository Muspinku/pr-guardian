/**
 * webhook.ts — small GitHub webhook server (no dependencies, Node http).
 *
 *   POST /webhook   GitHub events: pull_request (opened/synchronize/reopened),
 *                   issues (opened), check_run (completed + failure), ping.
 *   GET  /health    liveness probe.
 *   GET  /status    live monitoring (status.json + kill switch state).
 *   POST /stop      engage the kill switch (same as `pr-guardian stop`).
 *
 * Security:
 * - When GITHUB_WEBHOOK_SECRET is set, every delivery must carry a valid
 *   X-Hub-Signature-256 HMAC-SHA256. Invalid or missing signatures are
 *   rejected (401) and logged. When no secret is configured (local demo
 *   only) deliveries are accepted but the trace records that the signature
 *   was NOT verified — never run an unverified server against a real repo.
 * - The secret itself is never logged, never written to a trace, and only
 *   read from the environment.
 * - Every event is processed through the same engine as `run` (Trigger →
 *   Plan → Act → Check → Report), with the kill switch checked first and
 *   idempotency preventing double-posts.
 * - Polling fallback: the `run` command still works on its own. When
 *   WEBHOOK_POLL_MINUTES > 0 the server also runs a full poll cycle on
 *   that interval, so a missed webhook never leaves the repo unguarded.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { GitHubClient } from "./github.js";
import { runCycle } from "./engine.js";
import { Tracer } from "./trace.js";
import { Monitor } from "./monitor.js";
import { engageKillSwitch, isKillSwitchEngaged } from "./killswitch.js";
import { redact } from "./policy.js";

/** Verify a GitHub X-Hub-Signature-256 header against the raw body. */
export function verifySignature(secret: string, rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!signatureHeader) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface WebhookServerOptions {
  makeClient: () => GitHubClient;
  owner: string;
  repo: string;
  port: number;
  secret?: string;
  pollMinutes?: number;
  tracesDir: string;
  rootDir: string;
  /** True only when the client really writes to GitHub. */
  live: boolean;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createWebhookServer(opts: WebhookServerOptions) {
  const monitor = new Monitor(opts.tracesDir);
  const secret = opts.secret ?? "";
  if (!secret) {
    console.log("WARNING: GITHUB_WEBHOOK_SECRET is not set — deliveries will be accepted WITHOUT signature verification. Local demo only.");
  }

  async function handleEvent(event: string, payload: Record<string, unknown>, tracer: Tracer): Promise<{ handled: boolean; detail: string }> {
    const client = opts.makeClient();
    const live = opts.live;
    if (event === "ping") return { handled: true, detail: "pong" };
    if (event === "pull_request" && ["opened", "synchronize", "reopened"].includes(String(payload.action))) {
      const pr = payload.pull_request as { number: number };
      tracer.log("TRIGGER", "webhook-pull-request", { action: payload.action, pr: pr.number });
      const r = await runCycle(client, opts.owner, opts.repo, tracer, monitor, { live, onlyPr: pr.number, rootDir: opts.rootDir });
      return { handled: true, detail: `processed PR #${pr.number}: ${r.prs} PR(s), ${r.blocked} blocked` };
    }
    if (event === "issues" && payload.action === "opened") {
      const issue = payload.issue as { number: number };
      tracer.log("TRIGGER", "webhook-issue", { issue: issue.number });
      const r = await runCycle(client, opts.owner, opts.repo, tracer, monitor, { live, onlyIssue: issue.number, rootDir: opts.rootDir });
      return { handled: true, detail: `processed issue #${issue.number}: ${r.issues} issue(s), ${r.docsPrsOpened} docs PR(s)` };
    }
    if (event === "check_run" && payload.action === "completed") {
      const run = payload.check_run as { conclusion: string | null; pull_requests?: Array<{ number: number }>; check_suite?: { head_branch?: string } };
      if (run.conclusion !== "failure") return { handled: true, detail: `check run ${run.conclusion} — nothing to do` };
      const prNumber = run.pull_requests?.[0]?.number;
      if (prNumber === undefined) {
        tracer.log("CHECK", "webhook-check-run-no-pr", { conclusion: run.conclusion });
        return { handled: true, detail: "failing check run is not attached to a PR — skipped" };
      }
      tracer.log("TRIGGER", "webhook-check-run-failed", { pr: prNumber });
      const r = await runCycle(client, opts.owner, opts.repo, tracer, monitor, { live, onlyPr: prNumber, rootDir: opts.rootDir });
      return { handled: true, detail: `diagnosed failing check on PR #${prNumber}: ${r.prs} PR(s)` };
    }
    return { handled: false, detail: `event ${event}/${String(payload.action ?? "")} is not handled` };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") {
        send(res, 200, { ok: true, killSwitchEngaged: isKillSwitchEngaged(opts.rootDir) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/status") {
        send(res, 200, { ...monitor.current, killSwitchEngaged: isKillSwitchEngaged(opts.rootDir) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/stop") {
        const path = engageKillSwitch(opts.rootDir);
        send(res, 200, { ok: true, message: `kill switch engaged (${path})` });
        return;
      }
      if (req.method === "POST" && url.pathname === "/webhook") {
        const raw = await readBody(req);
        const event = req.headers["x-github-event"] as string | undefined;
        const signature = req.headers["x-hub-signature-256"] as string | undefined;
        const tracer = new Tracer(opts.tracesDir);
        if (!event) {
          tracer.log("POLICY", "webhook-no-event", {});
          send(res, 400, { ok: false, error: "missing X-GitHub-Event header" });
          return;
        }
        if (secret) {
          if (!verifySignature(secret, raw, signature)) {
            tracer.log("POLICY", "webhook-bad-signature", { event });
            send(res, 401, { ok: false, error: "invalid X-Hub-Signature-256" });
            return;
          }
        } else {
          tracer.log("POLICY", "webhook-unverified", { event, note: "no GITHUB_WEBHOOK_SECRET configured — signature NOT verified (local demo only)" });
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        } catch {
          send(res, 400, { ok: false, error: "body is not valid JSON" });
          return;
        }
        const result = await handleEvent(event, payload, tracer);
        tracer.log("REPORT", "webhook-event", { event, handled: result.handled, detail: redact(result.detail) });
        send(res, result.handled ? 200 : 202, { ok: true, ...result });
        return;
      }
      send(res, 404, { ok: false, error: "unknown route (use POST /webhook, GET /health, GET /status, POST /stop)" });
    } catch (err) {
      console.error(`webhook error: ${(err as Error).message}`);
      send(res, 500, { ok: false, error: (err as Error).message });
    }
  });

  // Polling fallback: a missed webhook never leaves the repo unguarded.
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  if (opts.pollMinutes && opts.pollMinutes > 0) {
    console.log(`Polling fallback enabled: full cycle every ${opts.pollMinutes} minute(s).`);
    pollTimer = setInterval(async () => {
      try {
        const tracer = new Tracer(opts.tracesDir);
        tracer.log("TRIGGER", "webhook-poll", { intervalMinutes: opts.pollMinutes });
        await runCycle(opts.makeClient(), opts.owner, opts.repo, tracer, monitor, { live: opts.live, rootDir: opts.rootDir });
      } catch (err) {
        console.error(`poll cycle failed: ${(err as Error).message}`);
      }
    }, opts.pollMinutes * 60_000);
    pollTimer.unref();
  }

  return {
    listen(): Promise<number> {
      return new Promise((resolve) => {
        server.listen(opts.port, () => {
          console.log(`PR Guardian webhook listening on :${opts.port} (repo ${opts.owner}/${opts.repo}, ${opts.live ? "live" : "mock"} mode, signature ${secret ? "required" : "NOT configured — demo only"})`);
          resolve(opts.port);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        if (pollTimer) clearInterval(pollTimer);
        server.close(() => resolve());
      });
    },
  };
}
