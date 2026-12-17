// test-reason: wall RFC 2104 (the Claude Code CLI sends its session proof and refuses an answer that does not verify)
import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("CLI uses x-act-session-proof and verifies x-act-session-answer", async () => {
  const providers = [{ id: "high-p", connection: "connected", metered: true, meters: [{ leftPercent: 88 }] }];
  const models = [{ id: "m-high", provider: "high-p" }];
  let valid = true;
  const home = mkdtempSync(join(tmpdir(), "act-pick-model-"));
  const secret = "test-local-secret";
  writeFileSync(join(home, "local-session.key"), secret);
  const digest = createHash("sha256").update(secret).digest();
  const empty = createHash("sha256").digest("base64url");
  let rawSessionSeen = false;
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.headers.has("x-act-session")) rawSessionSeen = true;
      const proof = req.headers.get("x-act-session-proof");
      if (!proof) return new Response("unauthorized", { status: 401 });
      const [at, nonce, mac] = proof.split(".");
      const u = new URL(req.url);
      const expected = createHmac("sha256", digest)
        .update(["act-session/1", u.host, req.method, u.pathname + u.search, at, nonce, empty].join("\n"))
        .digest("base64url");
      if (mac !== expected) return new Response(null, { status: 401 });
      const body = u.pathname === "/api/providers"
        ? JSON.stringify({ providers })
        : JSON.stringify({ object: "list", data: models });
      const bodyHash = createHash("sha256").update(body).digest("base64url");
      const answer = createHmac("sha256", digest)
        .update(`act-session-answer/1\n${nonce}\n200\n${bodyHash}`)
        .digest("base64url");
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-act-session-answer": valid ? answer : "A".repeat(answer.length),
        },
      });
    },
  });
  try {
    const run = () => Bun.spawn(["sh", join(root, "scripts/bun.sh"), join(root, "scripts/pick-model.ts")], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ACT_HOME: home, ACT_URL: `http://127.0.0.1:${srv.port}` },
    });
    const proc = run();
    const [status, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect(status).toBe(0);
    expect(rawSessionSeen).toBe(false);
    expect(JSON.parse(stdout.trim())).toEqual({
      model: "m-high",
      provider: "high-p",
      leftPercent: 88,
      metered: true,
    });
    valid = false;
    expect(await run().exited).toBe(1);
  } finally {
    srv.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
