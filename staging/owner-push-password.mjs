import { createHmac, pbkdf2 } from "node:crypto";
import { promisify } from "node:util";
import { sameSecret } from "../workers/voice/src/security.mjs";

const internal = "https://owner-push.internal";
const namespaceId = "owner-push:owner-auth";
const prefix = "/stage-password/";
const verifierKey = "owner-password/v1";
const attemptsKey = "owner-password-attempts/v1";
const windowMs = 5 * 60 * 1000;
const maxAttempts = 12;
export const minOwnerPasswordLength = 20;
const noStore = { "Cache-Control": "no-store" };
const empty = (status) => new Response(null, { status, headers: noStore });
const state = (revision) => Response.json({ revision }, { headers: noStore });
const derivePassword = promisify(pbkdf2);

function proof(env, purpose, text) {
  const scope =
    env.OWNER_PORTAL_MODE === "production" ? "production" : "staging";
  return createHmac("sha256", env.OWNER_PUSH_STORAGE_KEY)
    .update("ppa/" + scope + "/" + purpose + "\n" + text)
    .digest("base64url");
}

async function digest(password, salt, env) {
  const peppered = proof(env, "password/v1", password);
  const value = await derivePassword(
    peppered,
    Buffer.from(salt, "base64url"),
    600000,
    32,
    "sha256",
  );
  return value.toString("base64url");
}

function activeRecord(record, bootstrap) {
  return record?.bootstrap === bootstrap ? record : null;
}

const passwordField = (value) =>
  typeof value === "string" && value.length >= 1 && value.length <= 256;

async function takeAttempt(storage, source, env) {
  const bucket = proof(env, "password-attempt/v1", source);
  const now = Date.now();
  return storage.transaction(async (tx) => {
    const current = (await tx.get(attemptsKey)) ?? [];
    const active = current.filter((item) => item.until > now);
    const index = active.findIndex((item) => item.bucket === bucket);
    const previous = active[index];
    if (previous?.count >= maxAttempts) return false;
    if (index >= 0) active.splice(index, 1);
    const attempt = {
      bucket,
      count: (previous?.count ?? 0) + 1,
      until: previous?.until ?? now + windowMs,
    };
    active.push(attempt);
    // Keep state bounded without retaining source addresses.
    await tx.put(attemptsKey, active.slice(-128));
    return attempt;
  });
}

async function releaseAttempt(storage, attempt) {
  await storage.transaction(async (tx) => {
    const attempts = (await tx.get(attemptsKey)) ?? [];
    const current = attempts.find(
      (item) => item.bucket === attempt.bucket && item.until === attempt.until,
    );
    if (!current) return;
    current.count -= 1;
    await tx.put(
      attemptsKey,
      attempts.filter((item) => item.count > 0),
    );
  });
}

async function matches(password, record, env) {
  return record
    ? sameSecret(await digest(password, record.salt, env), record.digest)
    : sameSecret(password, env.OWNER_PANEL_SECRET);
}

export async function requestStagePassword(env, operation, data) {
  const ns = env.OWNER_PUSH_REGISTRY;
  return ns
    .get(ns.idFromName(namespaceId))
    .fetch(internal + prefix + operation, {
      method: data ? "POST" : "GET",
      ...(data && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    });
}

export async function routeStagePasswordInternal(request, storage, env) {
  if (
    env.OWNER_PUSH_MODE !== "staging" ||
    env.OWNER_CLARIFICATION_MODE !== "staging" ||
    env.OWNER_PORTAL_MODE === "production"
  )
    return null;
  return routePasswordInternal(request, storage, env);
}

export async function routeProductionPasswordInternal(request, storage, env) {
  if (env.OWNER_PORTAL_MODE !== "production") return null;
  return routePasswordInternal(request, storage, env);
}

async function routePasswordInternal(request, storage, env) {
  const url = new URL(request.url);
  if (url.origin !== internal || !url.pathname.startsWith(prefix)) return null;
  const operation = url.pathname.slice(prefix.length);
  if (
    typeof env.OWNER_PUSH_STORAGE_KEY !== "string" ||
    env.OWNER_PUSH_STORAGE_KEY.length < 32 ||
    !["state", "verify", "change"].includes(operation) ||
    url.search
  )
    return empty(404);
  if (request.method !== (operation === "state" ? "GET" : "POST"))
    return empty(405);
  const bootstrap = proof(env, "password-bootstrap/v1", env.OWNER_PANEL_SECRET);
  if (operation === "state") {
    const record = activeRecord(await storage.get(verifierKey), bootstrap);
    return state(record?.revision ?? null);
  }

  let input;
  try {
    input = await request.json();
  } catch {
    return empty(400);
  }
  if (
    !input ||
    !passwordField(input.password) ||
    typeof input.source !== "string" ||
    !/^[a-z0-9:.]{1,64}$/i.test(input.source)
  )
    return empty(400);
  if (
    operation === "change" &&
    (!passwordField(input.newPassword) ||
      Array.from(input.newPassword).length < minOwnerPasswordLength ||
      input.newPassword === input.password ||
      sameSecret(input.newPassword, env.OWNER_PANEL_SECRET))
  )
    return empty(400);
  const attempt = await takeAttempt(storage, input.source, env);
  if (!attempt) return empty(429);
  const current = activeRecord(await storage.get(verifierKey), bootstrap);
  if (!(await matches(input.password, current, env))) return empty(401);
  await releaseAttempt(storage, attempt);
  if (operation === "verify") return state(current?.revision ?? null);

  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
    "base64url",
  );
  const record = {
    revision: crypto.randomUUID(),
    salt,
    digest: await digest(input.newPassword, salt, env),
    bootstrap,
  };
  const changed = await storage.transaction(async (tx) => {
    const latest = activeRecord(await tx.get(verifierKey), bootstrap);
    if (latest?.revision !== current?.revision) return false;
    await tx.put(verifierKey, record);
    return true;
  });
  return changed ? state(record.revision) : empty(409);
}
