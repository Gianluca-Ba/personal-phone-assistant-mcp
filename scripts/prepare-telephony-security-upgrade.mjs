// Builds and compares private production candidates. This script never uploads.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { patchPhoneSecurity } from "./patch-phone-security.mjs";
import { patchPhoneAudit } from "./patch-phone-audit.mjs";
import { hardenPhoneNotificationEgress } from "./patch-phone-notification-egress.mjs";
import {
  patchVoiceAuditBridge,
  patchVoiceAuditIndex,
} from "./patch-voice-audit.mjs";
import {
  patchVoiceIngress,
  patchVoicePhoneStatus,
} from "./patch-voice-phone-status.mjs";

const [kind, mapPath, configPath, resultPath, phase] = process.argv.slice(2);
assert(
  ["phone", "voice"].includes(kind) &&
    mapPath &&
    configPath &&
    resultPath &&
    (kind === "voice" ||
      ["bridge", "drain", "locked", "audit"].includes(phase)),
  "Usage: prepare-telephony-security-upgrade.mjs phone|voice PRIVATE_ACTIVE_MAP PRIVATE_CONFIG PRIVATE_OUTPUT bridge|drain|locked|audit",
);
const privateRoot = resolve(".wrangler");
const result = resolve(resultPath);
for (const path of [mapPath, configPath, result])
  assert(
    resolve(path).startsWith(privateRoot + sep),
    "Keep release inputs and output under .wrangler",
  );
const read = (path) => readFileSync(path, "utf8");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const config = JSON.parse(read(configPath));
assert.equal(
  config.keep_vars,
  true,
  "Use the private configuration verified against active settings",
);

function moduleKey(path) {
  return (
    path.match(/(?:^|\/)((?:scripts|node_modules|workers)\/.*)$/)?.[1] ??
    basename(path)
  );
}

function sources(map) {
  assert.equal(
    map.sources.length,
    map.sourcesContent.length,
    "Sources missing from build",
  );
  const result = new Map();
  for (let index = 0; index < map.sources.length; index++) {
    const key = moduleKey(map.sources[index]);
    const source = map.sourcesContent[index];
    assert(
      !result.has(key) && typeof source === "string",
      "Invalid or duplicate source",
    );
    result.set(key, source);
  }
  return result;
}

async function sourceMap(path) {
  if (path.endsWith(".map")) return JSON.parse(read(path));
  const bytes = readFileSync(path);
  const separator = bytes.indexOf("\r\n");
  const boundary = bytes.subarray(2, separator).toString();
  assert(
    separator > 2 && /^[A-Za-z0-9_-]+$/.test(boundary),
    "Invalid Wrangler dry upload",
  );
  const form = await new Response(bytes, {
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
  }).formData();
  const maps = [...form].filter(([name]) => name.endsWith(".map"));
  assert(
    maps.length === 1 && typeof maps[0][1] !== "string",
    "Need one Worker source map",
  );
  return JSON.parse(await maps[0][1].text());
}

function write(relativePath, value) {
  const path = resolve(result, relativePath);
  assert(path.startsWith(result + sep), "Invalid release file");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, value, { mode: 0o600 });
  return path;
}

const baseline = sources(await sourceMap(mapPath));
const expected = new Map(baseline);
let vars = config.vars;
let observability = config.observability;
let services = config.services;
let entry;
if (kind === "phone") {
  assert.equal(config.name, "personal-phone-assistant");
  const active = baseline.get("phone.mjs");
  assert(
    active && read(config.main) === active,
    "Phone config entry differs from deployed source",
  );
  if (phase === "audit") {
    assert.equal(vars?.OUTBOUND_LEGACY_SERVICE_API, "false");
    assert.equal(vars?.OUTBOUND_LEGACY_STATUS_API, "false");
  }
  const candidate =
    phase === "audit"
      ? patchPhoneAudit(active)
      : patchPhoneSecurity(hardenPhoneNotificationEgress(active));
  expected.set("phone.mjs", candidate);
  const updated =
    phase === "audit"
      ? [
          "workers/phone/src/maintenance.mjs",
          "workers/inbound/src/intake.mjs",
          "workers/notifications/src/provider.mjs",
          "workers/notifications/src/summary.mjs",
          "workers/notifications/src/privacy.mjs",
        ]
      : [
          "workers/phone/src/security.mjs",
          "workers/security/read-bounded-body.mjs",
          "workers/security/outbound-consent.mjs",
          "workers/notifications/src/provider.mjs",
        ];
  for (const path of updated) expected.set(path, read(path));
  entry = write("phone.mjs", candidate);
  vars = {
    ...vars,
    OUTBOUND_LEGACY_SERVICE_API: phase === "bridge" ? "true" : "false",
    OUTBOUND_LEGACY_STATUS_API:
      phase === "locked" || phase === "audit" ? "false" : "true",
  };
  // Even compatibility callbacks that are still draining must not log URLs.
  observability = {
    ...observability,
    logs: { ...observability?.logs, invocation_logs: false },
  };
} else {
  assert.equal(config.name, "personal-phone-assistant-voice");
  const bridge = "workers/voice/src/bridge.mjs";
  assert(baseline.has(bridge), "Voice bridge missing from active sources");
  expected.set(
    bridge,
    phase === "audit"
      ? patchVoiceAuditBridge(baseline.get(bridge))
      : patchVoicePhoneStatus(baseline.get(bridge)),
  );
  const voiceIndex = "workers/voice/src/index.mjs";
  const boundedBody = "workers/security/read-bounded-body.mjs";
  assert(baseline.has(voiceIndex), "Voice entry missing");
  expected.set(
    voiceIndex,
    phase === "audit"
      ? patchVoiceAuditIndex(baseline.get(voiceIndex))
      : patchVoiceIngress(
          baseline.get(voiceIndex),
          "../../security/read-bounded-body.mjs",
        ),
  );
  expected.set(boundedBody, read(boundedBody));
  if (phase === "audit") {
    for (const path of [
      "workers/voice/src/spoken-boundaries.mjs",
      "workers/voice/src/spelling.mjs",
    ])
      if (!baseline.has(path)) expected.set(path, read(path));
  }
  for (const [path, source] of expected) {
    assert(
      path === boundedBody ||
        /^(workers\/voice\/src|scripts)\/[A-Za-z0-9_./-]+\.mjs$/.test(path),
      "Unexpected Voice dependency",
    );
    assert(!path.split("/").includes(".."), "Invalid Voice dependency");
    write("source/" + path, source);
  }
  entry = resolve(result, "source/workers/voice/src/index.mjs");
  assert(
    !!services?.some(
      (binding) =>
        binding.binding === "PHONE_STATUS" &&
        binding.service === "personal-phone-assistant" &&
        binding.entrypoint === "PhoneVoice",
    ) ===
      (phase === "audit"),
    "Unexpected Voice status binding",
  );
  if (phase !== "audit")
    services = [
      ...(services ?? []),
      {
        binding: "PHONE_STATUS",
        service: "personal-phone-assistant",
        entrypoint: "PhoneVoice",
      },
    ];
}
const candidateConfig = write(
  "wrangler.json",
  JSON.stringify(
    {
      ...config,
      main: entry,
      vars,
      observability,
      services,
    },
    null,
    2,
  ),
);
const bundle = resolve(result, kind + ".bundle");
try {
  execFileSync(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      "deploy",
      "--dry-run",
      "--outfile",
      bundle,
      "--config",
      candidateConfig,
    ],
    {
      stdio: "pipe",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      timeout: 120_000,
    },
  );
} catch (error) {
  write("dry-run.log", String(error.stderr ?? error.message));
  throw new Error("Dry bundle failed; see the private release log");
}
const bundled = sources(await sourceMap(bundle));
assert.equal(bundled.size, expected.size, "Bundle source count drifted");
for (const [path, source] of expected)
  assert.equal(
    bundled.get(path) === source,
    true,
    "Unexpected source drift in " + path,
  );
const proof = {
  worker: config.name,
  phase: kind === "phone" || phase === "audit" ? phase : "private callbacks",
  sources_verified: bundled.size,
  changed_sources: [...expected]
    .filter(([path, source]) => baseline.get(path) !== source)
    .map(([path]) => path),
  bundle_sha256: digest(readFileSync(bundle)),
};
write("proof.json", JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof));
