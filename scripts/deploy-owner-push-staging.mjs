// Provision or remove one isolated synthetic staging installation. Credentials
// stay in a private local directory. No phone, production bindings or APNs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  lstatSync,
  renameSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const action = process.argv[2];
if (!["--deploy", "--status", "--remove"].includes(action))
  throw Error(
    "Use --deploy, --status or --remove for the dedicated synthetic stage.",
  );
process.umask(0o077);
const root = join(homedir(), ".config/personal-phone-assistant/staging-push");
const metadata = join(root, "installation.json"),
  password = join(root, "owner-password"),
  secretFile = join(root, "worker-secrets.json");
const wrangler = resolve("node_modules/wrangler/bin/wrangler.js"),
  main = resolve("staging/owner-push-worker.mjs");
const temp = mkdtempSync(join(tmpdir(), "ppa-push-deploy-"));
const cli = (args) =>
  execFileSync(process.execPath, [wrangler, ...args], {
    cwd: temp,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 90000,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  });
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const secretNames = [
  "OWNER_PANEL_SECRET",
  "OWNER_PUSH_VAPID_PUBLIC_KEY",
  "OWNER_PUSH_VAPID_PRIVATE_KEY",
  "OWNER_PUSH_VAPID_SUBJECT",
  "OWNER_PUSH_STORAGE_KEY",
].sort();
const classNames = {
  VOICE_SESSIONS: "SyntheticPushCall",
  OWNER_PUSH_REGISTRY: "SimulatedPushRegistry",
};
const namePattern = /^ppa-owner-push-staging(?:-[a-f0-9]{8})?$/;
function writeState(state) {
  const p = metadata + "." + randomUUID() + ".tmp";
  writeFileSync(p, JSON.stringify(state), { mode: 0o600, flag: "wx" });
  renameSync(p, metadata);
}
async function run() {
  const { accounts } = JSON.parse(cli(["whoami", "--json"]));
  assert.equal(accounts.length, 1, "Select a single Wrangler account");
  const { id: account } = accounts[0];
  const auth = JSON.parse(cli(["auth", "token", "--json"])),
    key = auth.token ?? auth.oauth_token ?? auth.api_token;
  assert.ok(key, "Wrangler credential unavailable");
  const api = (path, method = "GET") =>
    fetch("https://api.cloudflare.com/client/v4/accounts/" + account + path, {
      method,
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  const readApi = async (path) => {
    const r = await api(path);
    assert.equal(r.status, 200, "Cloudflare read unavailable");
    const j = await r.json();
    assert.equal(j.success, true);
    return j.result;
  };
  const subdomain = (await readApi("/workers/subdomain")).subdomain;
  assert.match(subdomain, /^[a-z0-9-]+$/);
  mkdirSync(root, { mode: 0o700, recursive: true });
  const stat = lstatSync(root);
  assert.ok(
    stat.isDirectory() && (stat.mode & 0o077) === 0,
    "Private staging directory required",
  );
  let state;
  if (existsSync(metadata)) {
    state = read(metadata);
    assert.equal(state.account, account);
    assert.match(state.name, namePattern);
    assert.equal(
      state.origin,
      "https://" + state.name + "." + subdomain + ".workers.dev",
    );
    for (const p of [password, secretFile, metadata]) {
      const s = lstatSync(p);
      assert.ok(
        s.isFile() && (s.mode & 0o077) === 0,
        "Private staging file required",
      );
    }
  } else {
    assert.equal(action, "--deploy", "No local staging installation");
    assert.ok(
      !existsSync(password) && !existsSync(secretFile),
      "Refusing unowned local files",
    );
    let name = "ppa-owner-push-staging";
    let availability = await api("/workers/scripts/" + name + "/settings");
    if (availability.ok) {
      name += "-" + randomBytes(4).toString("hex");
      availability = await api("/workers/scripts/" + name + "/settings");
    }
    assert.equal(availability.status, 404, "New staging name must be unused");
    const origin = "https://" + name + "." + subdomain + ".workers.dev";
    const owner = randomBytes(40).toString("base64url");
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    // VAPID scalar is exactly 32 bytes in the Web Push configuration.
    const privateKey = Buffer.alloc(32);
    const d = ecdh.getPrivateKey();
    d.copy(privateKey, 32 - d.length);
    writeFileSync(password, owner + "\n", { flag: "wx", mode: 0o600 });
    writeFileSync(
      secretFile,
      JSON.stringify({
        OWNER_PANEL_SECRET: owner,
        OWNER_PUSH_VAPID_PUBLIC_KEY: ecdh.getPublicKey().toString("base64url"),
        OWNER_PUSH_VAPID_PRIVATE_KEY: privateKey.toString("base64url"),
        OWNER_PUSH_VAPID_SUBJECT: origin + "/owner/",
        OWNER_PUSH_STORAGE_KEY: randomBytes(32).toString("base64url"),
      }),
      { flag: "wx", mode: 0o600 },
    );
    state = { account, origin, name, marker: randomUUID(), version: null };
    writeState(state);
  }
  const script = "/workers/scripts/" + state.name;
  const previous = await api(script + "/settings");
  const vars = {
    OWNER_CLARIFICATION_MODE: "staging",
    OWNER_PUSH_MODE: "staging",
    OWNER_PUSH_TRANSPORT: "simulated",
    OWNER_PUSH_DEMO: "synthetic",
    OWNER_PANEL_ORIGIN: state.origin,
    OWNER_PUSH_STAGE_ID: state.marker,
  };
  function checkBindings(bindings) {
    assert.deepEqual(
      bindings.map((b) => b.name).sort(),
      [...Object.keys(vars), ...Object.keys(classNames), ...secretNames].sort(),
      "Staging binding set changed",
    );
    for (const [name, value] of Object.entries(vars)) {
      const b = bindings.find((x) => x.name === name);
      assert.equal(b.type, "plain_text");
      assert.equal(b.text, value, "Staging ownership/settings mismatch");
    }
    for (const name of secretNames)
      assert.equal(bindings.find((x) => x.name === name).type, "secret_text");
    for (const [name, cls] of Object.entries(classNames)) {
      const b = bindings.find((x) => x.name === name);
      assert.equal(b.type, "durable_object_namespace");
      assert.equal(b.class_name, cls);
      assert.match(b.namespace_id, /^[0-9a-f]{32}$/);
      assert.ok(!b.script_name || b.script_name === state.name);
    }
  }
  if (previous.ok) checkBindings((await previous.json()).result.bindings);
  else assert.equal(previous.status, 404, "Cannot verify staging identity");
  if (action === "--remove") {
    if (previous.ok) {
      const del = await api(script, "DELETE");
      assert.ok(del.ok, "Dedicated staging cleanup failed");
    }
    assert.equal((await api(script + "/settings")).status, 404);
    let cursor;
    do {
      const j = await (
        await api(
          "/workers/durable_objects/namespaces" +
            (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        )
      ).json();
      assert.equal(j.success, true);
      assert.ok(!j.result.some((n) => n.script === state.name));
      cursor = j.result_info?.cursor;
    } while (cursor);
    console.log(
      "Dedicated staging Worker and its namespaces absent. Local secrets retained privately.",
    );
    return;
  }
  if (action === "--deploy") {
    const config = join(temp, "wrangler.json");
    writeFileSync(
      config,
      JSON.stringify({
        name: state.name,
        main,
        account_id: account,
        compatibility_date: "2026-10-01",
        compatibility_flags: ["nodejs_compat"],
        workers_dev: true,
        preview_urls: false,
        observability: { enabled: false },
        logpush: false,
        vars,
        durable_objects: {
          bindings: Object.entries(classNames).map(([name, class_name]) => ({
            name,
            class_name,
          })),
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: Object.values(classNames) },
        ],
      }),
      { mode: 0o600 },
    );
    cli([
      "deploy",
      "--config",
      config,
      "--secrets-file",
      secretFile,
      "--no-autoconfig",
    ]);
  }
  const settings = await readApi(script + "/settings");
  checkBindings(settings.bindings);
  assert.notEqual(settings.observability?.enabled, true);
  assert.notEqual(settings.logpush, true);
  const dep = await readApi(script + "/deployments");
  const newest = dep.deployments[0];
  assert.equal(newest.versions.length, 1);
  assert.equal(newest.versions[0].percentage, 100);
  state.version = newest.versions[0].version_id;
  writeState(state);
  console.log(
    JSON.stringify({
      origin: state.origin,
      version: state.version,
      resource: state.name,
      workerBindings:
        "2 isolated DO; no services, databases, carrier or push egress",
      ownerPasswordFile: password,
    }),
  );
}
try {
  await run();
} catch (e) {
  // The CLI and assertion values can include configuration. Print only safe summaries.
  const key = String(e.stderr ?? "").match(/\[code:\s*(\d+)\]/)?.[1];
  console.error(
    "Staging operation failed",
    e.name,
    e.status ?? "",
    key ?? "",
    String(e.stack ?? "").match(/deploy-owner-push-staging\.mjs:\d+/)?.[0] ??
      "",
  );
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
