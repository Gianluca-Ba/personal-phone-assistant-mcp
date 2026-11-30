// Prepare and compare a notification-only upgrade without uploading anything.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { upgradePhoneSummary } from "./patch-phone-summary.mjs";

const [mapPath, configPath, outputPath] = process.argv.slice(2);
assert(
  mapPath && configPath && outputPath,
  "Usage: prepare-phone-summary-upgrade.mjs ACTIVE_SOURCE_MAP MATCHING_PRIVATE_WRANGLER_CONFIG PRIVATE_OUTPUT_DIR",
);
const privateRoot = resolve(".wrangler");
const output = resolve(outputPath);
assert(
  output.startsWith(privateRoot + sep),
  "Use an output directory under .wrangler",
);
assert(
  resolve(mapPath).startsWith(privateRoot + sep),
  "Keep the active map under .wrangler",
);
assert(
  resolve(configPath).startsWith(privateRoot + sep),
  "Keep Worker settings under .wrangler",
);
const read = (file) => readFileSync(file, "utf8");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const config = JSON.parse(read(configPath));
assert(
  config.name === "personal-phone-assistant" && config.keep_vars === true,
  "Use a verified configuration for the existing Phone Worker with keep_vars enabled",
);
const activeMap = JSON.parse(read(mapPath));

function sources(map) {
  assert(
    map.sources.length === map.sourcesContent.length,
    "Source map missing content",
  );
  const list = new Map();
  for (let index = 0; index < map.sources.length; index++) {
    const path = map.sources[index];
    const key =
      path.match(/(?:^|\/)((?:scripts|node_modules|workers)\/.*)$/)?.[1] ??
      basename(path);
    assert(
      !list.has(key) && typeof map.sourcesContent[index] === "string",
      "Invalid source map",
    );
    list.set(key, map.sourcesContent[index]);
  }
  return list;
}

const activeSources = sources(activeMap);
const baseline = activeSources.get("phone.mjs");
assert(
  baseline && read(config.main) === baseline,
  "Private Wrangler entry differs from the active source",
);
const patched = upgradePhoneSummary(
  baseline,
  resolve("workers/notifications/src/provider.mjs"),
).source;
const privacyModule = "workers/notifications/src/privacy.mjs";
const allowed = new Set([
  "workers/notifications/src/provider.mjs",
  "workers/notifications/src/summary.mjs",
  privacyModule,
  // Phone uses these helpers only for interpreting content in the summary.
  "scripts/jp-backchannel.mjs",
  "scripts/jp-recipient-evidence.mjs",
]);
mkdirSync(output, { recursive: true, mode: 0o700 });
const write = (name, value) =>
  writeFileSync(resolve(output, name), value, { mode: 0o600 });
const bundle = resolve(output, "phone.bundle");
write("phone.mjs", patched);
write(
  "wrangler.json",
  JSON.stringify({ ...config, main: resolve(output, "phone.mjs") }, null, 2),
);
execFileSync(
  process.execPath,
  [
    "node_modules/wrangler/bin/wrangler.js",
    "deploy",
    "--dry-run",
    "--outfile",
    bundle,
    "--config",
    resolve(output, "wrangler.json"),
  ],
  {
    stdio: "pipe",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    timeout: 120_000,
  },
);

// Wrangler's --outfile is the multipart upload body. Inspect it offline.
const bytes = readFileSync(bundle);
const separator = bytes.indexOf("\r\n");
const boundary = bytes.subarray(2, separator).toString();
assert(
  separator > 2 && /^[A-Za-z0-9_-]+$/.test(boundary),
  "Invalid Wrangler bundle",
);
const form = await new Response(bytes, {
  headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
}).formData();
const maps = [...form].filter(([name]) => name.endsWith(".map"));
assert(
  maps.length === 1 && typeof maps[0][1] !== "string",
  "Expected exactly one Worker source map",
);
const candidateSources = sources(JSON.parse(await maps[0][1].text()));
const addsPrivacyModule = !activeSources.has(privacyModule);
assert(
  candidateSources.size === activeSources.size + Number(addsPrivacyModule),
  "Worker source count changed",
);
const changed = addsPrivacyModule ? [privacyModule] : [];
assert.equal(candidateSources.get(privacyModule), read(privacyModule));
for (const [path, active] of activeSources) {
  const candidate = candidateSources.get(path);
  const expected =
    path === "phone.mjs" ? patched : allowed.has(path) ? read(path) : active;
  assert(candidate === expected, `Unexpected difference in ${path}`);
  if (candidate !== active) changed.push(path);
}
assert(
  changed.includes("phone.mjs") &&
    changed.includes("workers/notifications/src/provider.mjs"),
  "Expected notification changes are missing",
);
const proof = {
  verified: true,
  changed_sources: changed,
  total_sources: candidateSources.size,
  active_entry_sha256: digest(baseline),
  entry_sha256: digest(patched),
  bundle_sha256: digest(bytes),
};
write("proof.json", JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof));
