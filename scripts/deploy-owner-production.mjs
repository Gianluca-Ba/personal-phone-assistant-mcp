// Deploy only the dedicated owner portal. Do not update the telephone Workers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const action = process.argv[2];
assert.ok(
  ["--deploy", "--status"].includes(action),
  "Use --deploy or --status",
);
const name = "personal-phone-assistant-owner";
const directory = join(
  homedir(),
  ".config/personal-phone-assistant/production-owner",
);
const config = resolve("workers/owner/wrangler.jsonc");
const secretFile = join(directory, "worker-secrets.json");
const passwordFile = join(directory, "owner-password");
const approvalKeyFile = join(directory, "outbound-owner-proof");
const approvalSecretName = "OUTBOUND_OWNER_PROOF_SECRET";
const wrangler = resolve("node_modules/wrangler/bin/wrangler.js");
const baseSecrets = ["OWNER_PANEL_SECRET", "OWNER_PUSH_STORAGE_KEY"];
const vapidSecrets = [
  "OWNER_PUSH_VAPID_PRIVATE_KEY",
  "OWNER_PUSH_VAPID_PUBLIC_KEY",
];
const secretNames = [...baseSecrets, ...vapidSecrets];
const cli = (args) =>
  execFileSync(process.execPath, [wrangler, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
    timeout: 90000,
  });

function prepareSecrets() {
  process.umask(0o077);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  assert.ok(
    info.isDirectory() && (info.mode & 0o077) === 0,
    "Owner portal directory must be private",
  );
  if (!existsSync(secretFile)) {
    assert.ok(!existsSync(passwordFile), "Owner bootstrap file already exists");
    const password = randomBytes(40).toString("base64url");
    writeFileSync(
      secretFile,
      JSON.stringify({
        OWNER_PANEL_SECRET: password,
        OWNER_PUSH_STORAGE_KEY: randomBytes(32).toString("base64url"),
      }),
      { mode: 0o600, flag: "wx" },
    );
    writeFileSync(passwordFile, password + "\n", { mode: 0o600, flag: "wx" });
  }
  for (const path of [secretFile, passwordFile]) {
    const file = lstatSync(path);
    assert.ok(
      file.isFile() && (file.mode & 0o077) === 0,
      "Owner bootstrap file must be private",
    );
  }
  const configured = JSON.parse(readFileSync(secretFile, "utf8"));
  assert.equal(
    configured.OWNER_PANEL_SECRET,
    readFileSync(passwordFile, "utf8").trim(),
  );
  if (Object.keys(configured).length === baseSecrets.length) {
    assert.deepEqual(Object.keys(configured).sort(), baseSecrets);
    const vapid = createECDH("prime256v1");
    vapid.generateKeys();
    const raw = vapid.getPrivateKey();
    const scalar = Buffer.alloc(32);
    raw.copy(scalar, scalar.length - raw.length);
    configured.OWNER_PUSH_VAPID_PRIVATE_KEY = scalar.toString("base64url");
    configured.OWNER_PUSH_VAPID_PUBLIC_KEY = vapid
      .getPublicKey()
      .toString("base64url");
    const temp = secretFile + "." + randomBytes(8).toString("hex");
    writeFileSync(temp, JSON.stringify(configured), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, secretFile);
  }
  assert.deepEqual(Object.keys(configured).sort(), secretNames);
  assert.match(configured.OWNER_PUSH_VAPID_PRIVATE_KEY, /^[A-Za-z0-9_-]{43}$/);
  assert.match(configured.OWNER_PUSH_VAPID_PUBLIC_KEY, /^[A-Za-z0-9_-]{87}$/);
}

async function run() {
  const { accounts } = JSON.parse(cli(["whoami", "--json"]));
  assert.equal(
    accounts.length,
    1,
    "Select the single production Cloudflare account",
  );
  const auth = JSON.parse(cli(["auth", "token", "--json"]));
  const token = auth.token ?? auth.oauth_token ?? auth.api_token;
  assert.ok(token, "Cloudflare session unavailable");
  const root =
    "https://api.cloudflare.com/client/v4/accounts/" + accounts[0].id;
  const read = (path) =>
    fetch(root + path, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  const expectResult = async (path) => {
    const r = await read(path);
    assert.equal(r.status, 200, "Cloudflare read failed");
    const payload = await r.json();
    assert.equal(payload.success, true);
    return payload.result;
  };
  const { subdomain } = await expectResult("/workers/subdomain");
  assert.equal(
    subdomain,
    "barsaglini-gianluca",
    "Unexpected production account",
  );
  const origin = "https://" + name + "." + subdomain + ".workers.dev";
  const path = "/workers/scripts/" + name;
  const current = await read(path + "/settings");
  let existingSettings;
  function verify(settings, allowLegacy = false) {
    const binding = (n) => settings.bindings.find((b) => b.name === n);
    const push = !!binding("OWNER_PUSH_TEST_ENABLED");
    const approval = binding("MCP_OWNER_APPROVAL");
    const cutoff = binding("OWNER_SESSION_LEGACY_UNTIL");
    assert.ok(
      push || allowLegacy,
      "Owner notifications are not enabled in this version",
    );
    const names = [
      "DB",
      "OWNER_LIVE_DECISIONS",
      "OWNER_PANEL_ORIGIN",
      "OWNER_PORTAL_MODE",
      "OWNER_PUSH_REGISTRY",
      ...(push ? ["OWNER_PUSH_TEST_ENABLED", ...secretNames] : baseSecrets),
      ...(approval ? ["MCP_OWNER_APPROVAL", approvalSecretName] : []),
      ...(cutoff ? ["OWNER_SESSION_LEGACY_UNTIL"] : []),
    ];
    assert.deepEqual(settings.bindings.map((b) => b.name).sort(), names.sort());
    if (!allowLegacy)
      assert.ok(
        approval && cutoff,
        "Owner approval or session transition configuration missing",
      );
    if (cutoff) {
      assert.equal(cutoff.type, "plain_text");
      assert.ok(Number.isFinite(Date.parse(cutoff.text)));
    }
    if (approval) {
      assert.equal(approval.type, "service");
      assert.equal(approval.service, "personal-phone-assistant-mcp");
      assert.equal(approval.entrypoint, "OwnerApprovalServer");
      assert.equal(binding(approvalSecretName)?.type, "secret_text");
    }
    assert.equal(binding("OWNER_PORTAL_MODE")?.text, "production");
    assert.equal(binding("OWNER_PANEL_ORIGIN")?.text, origin);
    assert.equal(binding("OWNER_LIVE_DECISIONS")?.text, "false");
    if (push) assert.equal(binding("OWNER_PUSH_TEST_ENABLED")?.text, "true");
    assert.equal(
      binding("OWNER_PUSH_REGISTRY")?.class_name,
      "OwnerPortalRegistry",
    );
    assert.equal(
      binding("OWNER_PUSH_REGISTRY")?.type,
      "durable_object_namespace",
    );
    assert.equal(binding("DB")?.type, "d1");
    assert.equal(binding("OWNER_VOICE"), undefined);
    for (const n of push ? secretNames : baseSecrets)
      assert.equal(binding(n)?.type, "secret_text");
    assert.notEqual(settings.observability?.enabled, true);
    assert.notEqual(settings.logpush, true);
  }
  if (current.ok) {
    existingSettings = (await current.json()).result;
    verify(existingSettings, action === "--deploy");
    if (action === "--deploy")
      assert.ok(
        existsSync(secretFile),
        "Existing portal must have its local bootstrap configuration",
      );
  } else assert.equal(current.status, 404);
  if (action === "--deploy") {
    prepareSecrets();
    const file = lstatSync(approvalKeyFile);
    assert.ok(
      file.isFile() && (file.mode & 0o077) === 0,
      "Owner approval key file must be private",
    );
    const approvalKey = readFileSync(approvalKeyFile, "utf8").trim();
    assert.ok(
      /^[A-Za-z0-9_-]{43}$/.test(approvalKey),
      "Invalid owner approval key",
    );
    const secrets = JSON.parse(readFileSync(secretFile, "utf8"));
    assert.ok(
      Object.values(secrets).every((value) => value !== approvalKey),
      "Owner approval signing key must be dedicated",
    );
    const cutoff =
      existingSettings?.bindings.find(
        (binding) => binding.name === "OWNER_SESSION_LEGACY_UNTIL",
      )?.text ?? new Date(Date.now() + 8.5 * 3600_000).toISOString();
    const uploadFile = secretFile + "." + randomBytes(8).toString("hex");
    writeFileSync(
      uploadFile,
      JSON.stringify({
        ...secrets,
        [approvalSecretName]: approvalKey,
      }),
      { mode: 0o600, flag: "wx" },
    );
    try {
      cli([
        "deploy",
        "--config",
        config,
        "--keep-vars",
        "--var",
        "OWNER_SESSION_LEGACY_UNTIL:" + cutoff,
        "--secrets-file",
        uploadFile,
        "--no-autoconfig",
      ]);
    } finally {
      unlinkSync(uploadFile);
    }
  }
  verify(await expectResult(path + "/settings"));
  const result = await expectResult(path + "/deployments");
  const [deployed] = result.deployments[0].versions;
  assert.equal(result.deployments[0].versions.length, 1);
  assert.equal(deployed.percentage, 100);
  console.log(
    JSON.stringify({
      origin,
      version: deployed.version_id,
      ownerPasswordFile: passwordFile,
    }),
  );
}

try {
  await run();
} catch (error) {
  const code = String(error.stderr ?? "").match(/\[code:\s*(\d+)\]/)?.[1] ?? "";
  const location =
    String(error.stack ?? "").match(/deploy-owner-production\.mjs:\d+/)?.[0] ??
    "";
  console.error("Owner portal operation failed", error.name, code, location);
  process.exitCode = 1;
}
