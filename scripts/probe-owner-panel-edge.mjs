// Opt-in cloud integration check. Creates and deletes one random synthetic
// Worker and its own namespace. Never uses phone, D1, KV or Auth bindings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
if (process.argv[2] !== "--disposable")
  throw Error("Use --disposable to run the isolated cloud test.");
const wrangler = resolve("node_modules/wrangler/bin/wrangler.js");
const main = resolve("staging/owner-panel-worker.mjs");
const name = "ppa-demo-" + randomBytes(10).toString("hex");
const dir = mkdtempSync(join(tmpdir(), "ppa-owner-panel-"));
const config = join(dir, "wrangler.json");
const secrets = join(dir, "owner.json");
const cli = (args) =>
  execFileSync(process.execPath, [wrangler, ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    timeout: 90000,
  });
const run = async () => {
  const { accounts } = JSON.parse(cli(["whoami", "--json"]));
  assert.equal(
    accounts.length,
    1,
    "Run with a single explicitly selected staging account.",
  );
  const credential = JSON.parse(cli(["auth", "token", "--json"]));
  const token =
    credential.token ?? credential.oauth_token ?? credential.api_token;
  assert.equal(typeof token, "string");
  const api = (path, method = "GET") =>
    fetch(
      "https://api.cloudflare.com/client/v4/accounts/" + accounts[0].id + path,
      {
        method,
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      },
    );
  const scriptPath = "/workers/scripts/" + name;
  assert.equal(
    (await api(scriptPath + "/settings")).status,
    404,
    "Temporary script name must be absent.",
  );
  const info = await api("/workers/subdomain").then((r) => r.json());
  assert.match(info.result?.subdomain ?? "", /^[a-z0-9-]+$/);
  const origin =
    "https://" + name + "." + info.result.subdomain + ".workers.dev";
  const secret = randomBytes(40).toString("base64url");
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const cf = {
    name,
    main,
    account_id: accounts[0].id,
    compatibility_date: "2026-10-01",
    compatibility_flags: ["nodejs_compat"],
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: false },
    logpush: false,
    durable_objects: {
      bindings: [{ name: "VOICE_SESSIONS", class_name: "SyntheticCall" }],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SyntheticCall"] }],
    vars: {
      OWNER_CLARIFICATION_MODE: "staging",
      OWNER_PANEL_ORIGIN: origin,
      STAGE_CALL_IDS: ids.join(","),
    },
  };
  writeFileSync(config, JSON.stringify(cf), { mode: 0o600 });
  writeFileSync(secrets, JSON.stringify({ OWNER_PANEL_SECRET: secret }), {
    mode: 0o600,
  });
  const auth = {
    Authorization: "Basic " + Buffer.from("owner:" + secret).toString("base64"),
  };
  const get = (id, headers = auth) =>
    fetch(origin + "/owner/calls/" + id, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
  const post = (id, nonce, choice, source = origin) =>
    fetch(origin + "/owner/calls/" + id, {
      method: "POST",
      headers: { ...auth, Origin: source },
      body: new URLSearchParams({ nonce, choice }),
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
  console.log("Testing disposable Worker", name);
  let namespace;
  try {
    cli([
      "deploy",
      "--config",
      config,
      "--secrets-file",
      secrets,
      "--no-autoconfig",
    ]);
    rmSync(secrets);
    const settings = await api(scriptPath + "/settings").then((r) => r.json());
    const bindings = settings.result.bindings;
    assert.deepEqual(bindings.map((b) => b.name).sort(), [
      "OWNER_CLARIFICATION_MODE",
      "OWNER_PANEL_ORIGIN",
      "OWNER_PANEL_SECRET",
      "STAGE_CALL_IDS",
      "VOICE_SESSIONS",
    ]);
    const bind = bindings.find((b) => b.name === "VOICE_SESSIONS");
    assert.equal(bind.class_name, "SyntheticCall");
    assert.equal(
      bindings.find((b) => b.name === "OWNER_PANEL_SECRET").type,
      "secret_text",
    );
    namespace = bind.namespace_id;
    assert.match(namespace, /^[a-f0-9]+$/);
    // DNS and the fresh edge route can take a few seconds to propagate.
    let unauthorized;
    for (let i = 0; i < 12; i++) {
      unauthorized = await get(ids[0], {}).then(
        (r) => r.status,
        () => 0,
      );
      if (unauthorized === 401) break;
      await delay(1000);
    }
    assert.equal(unauthorized, 401, "Protected edge endpoint");
    async function question(id) {
      let first = await get(id);
      for (
        let attempt = 0;
        attempt < 4 &&
        first.status === 404 &&
        !first.headers.has("X-Synthetic-Call-Matched");
        attempt++
      ) {
        await first.body?.cancel();
        await delay(1000);
        first = await get(id);
      }
      const message = await first.text();
      assert.equal(
        first.status,
        200,
        "Owner endpoint did not open: " +
          [
            "Chiamata non disponibile",
            "Chiamata terminata",
            "Accedi come proprietario.",
            "Not found",
          ].find((item) => message.includes(item)) +
          " response " +
          first.status +
          " synthetic DO " +
          first.headers.get("X-Synthetic-Call-Matched"),
      );
      const page = await get(id);
      assert.equal(page.headers.get("Cache-Control"), "no-store");
      const match = (await page.text()).match(
        /name="nonce" value="([a-f0-9-]+)"/,
      );
      assert.ok(match, "Synthetic function call should reach the owner page");
      return match[1];
    }
    const nonce = await question(ids[0]);
    const other = await question(ids[1]);
    assert.equal((await get(randomUUID())).status, 404);
    assert.equal((await post(ids[1], nonce, "clarify")).status, 400);
    assert.equal(
      (await post(ids[0], nonce, "clarify", "https://unrelated.example"))
        .status,
      403,
    );
    assert.equal((await post(ids[0], nonce, "expand_authority")).status, 400);
    const replies = await Promise.all([
      post(ids[0], nonce, "clarify"),
      post(ids[0], nonce, "clarify"),
    ]);
    assert.deepEqual(replies.map((r) => r.status).sort(), [303, 409]);
    assert.equal((await post(ids[1], other, "close")).status, 303);
    for (const [i, choice] of [
      [0, "clarify"],
      [1, "close"],
    ]) {
      const page = await get(ids[i]);
      assert.equal(page.headers.get("X-Synthetic-Owner-Choice"), choice);
      assert.equal(page.headers.get("X-Synthetic-Tool-Output"), "true");
    }
    console.log(
      "HTTPS owner decision, cross-call isolation, explicit close and duplicate suppression passed.",
    );
    const expired = await question(ids[2]);
    await delay(31000);
    assert.equal((await post(ids[2], expired, "clarify")).status, 410);
    console.log("HTTPS expiry rejected a late decision.");
  } finally {
    // Only the cryptographically new name verified absent before this run.
    const del = await api(scriptPath, "DELETE");
    assert.ok(
      del.ok || del.status === 404,
      "Temporary Worker cleanup failed (" + del.status + ")",
    );
    assert.equal(
      (await api(scriptPath + "/settings")).status,
      404,
      "Temporary Worker still present",
    );
    let cursor;
    do {
      const listing = await api(
        "/workers/durable_objects/namespaces" +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
      ).then((r) => r.json());
      assert.equal(listing.success, true);
      assert.ok(
        !listing.result.some((n) => n.script === name || n.id === namespace),
        "Temporary DO namespace still present",
      );
      cursor = listing.result_info?.cursor;
    } while (cursor);
    console.log("Temporary Worker removed; no associated namespace remains.");
  }
};
try {
  await run();
} catch (error) {
  // CLI's stderr can include configuration. Display only sanitized messages.
  if (error.stderr || error.stdout) {
    const code = String(error.stderr ?? "").match(/\[code:\s*(\d+)\]/)?.[1];
    console.error("Wrangler command failed", error.status, code ?? "");
  } else console.error(error.name, String(error.message).slice(0, 400));
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
