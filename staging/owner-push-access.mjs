import { createHmac } from "node:crypto";
import { outboundOwnerApprovalId } from "../workers/security/outbound-consent.mjs";
import { ownerPanelEnabled } from "../workers/voice/src/owner-clarification.mjs";
import { sameSecret } from "../workers/voice/src/security.mjs";
import {
  minOwnerPasswordLength,
  requestStagePassword,
} from "./owner-push-password.mjs";

const home = "/owner/";
const access = home + "accesso";
const passwordPath = home + "password";
const devicePath = home + "dispositivi";
const notificationsPath = home + "notifiche";
const summariesPath = home + "riepiloghi";
const privateServices = new Set([
  home + "diagnostics/simulated",
  home + "monitor/state",
  home + "monitor/events",
]);
const callPath =
  /^\/owner\/calls\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const cookieName = "__Host-ppa-owner-stage";
const productionCookieName = "__Host-ppa-owner";
const lifetime = 8 * 60 * 60;
const sessionFields = /^(\d{1,12})\.([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;
const authenticatedSessionFields =
  /^v3\.(\d{1,12})\.([a-f0-9-]{36})\.(bootstrap|[a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;
const privateHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function privatePage(path) {
  return (
    [home, passwordPath, devicePath, notificationsPath, summariesPath].includes(
      path,
    ) ||
    callPath.test(path ?? "") ||
    !!outboundOwnerApprovalId(path)
  );
}

function returnTo(path) {
  return privatePage(path) ? path : home;
}

function redirect(path, extra = {}) {
  return new Response(null, {
    status: 303,
    headers: { ...privateHeaders, Location: path, ...extra },
  });
}

function page(title, content, status, production = false) {
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0a5b52"><title>${title} · Assistente telefonico</title>
<style>
:root{color-scheme:light;color:#192f2d;background:#f8f7f3;font:1rem/1.5 system-ui}
body{margin:0;padding:clamp(1rem,6vw,3rem)}main{max-width:26rem;margin:8vh auto}
h1{font-size:clamp(2rem,8vw,3rem);line-height:1.08;margin:.6rem 0 1rem}
label{display:block;font-weight:600;margin-top:1.1rem}
input,button{box-sizing:border-box;width:100%;font:inherit;min-height:48px;margin:.35rem 0;padding:.65rem .8rem;border-radius:.5rem}
input{border:1px solid #728b84;color:inherit;background:white}button{border:0;color:white;background:#0a5b52;font-weight:700;cursor:pointer}
a{color:#0a5b52} [role=alert]{color:#902919} :focus-visible{outline:3px solid #a85c1b;outline-offset:2px}
</style></head><body><main><p>Assistente telefonico${production ? "" : " · Staging"}</p><h1>${title}</h1>${content}</main></body></html>`,
    {
      status,
      headers: {
        ...privateHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

export function stageMissingPage(status = 404) {
  const title = status === 410 ? "Prova terminata" : "Pagina non trovata";
  return page(title, `<p><a href="${home}">Torna agli avvisi</a></p>`, status);
}

function loginForm(target, status = 200, production = false) {
  const message = {
    401: "Password non valida. Riprova.",
    429: "Troppi tentativi. Riprova tra qualche minuto.",
    503: "Accesso momentaneamente non disponibile. Riprova.",
  }[status];
  return page(
    "Accedi al pannello",
    `${message ? `<p role="alert">${message}</p>` : ""}
<form method="post" action="${access}">
<input type="hidden" name="next" value="${target}">
<input type="hidden" name="username" value="owner" autocomplete="username">
<label for="password">${production ? "Password del pannello" : "Password di staging"}</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256">
<button type="submit">Accedi</button></form>`,
    status,
    production,
  );
}

function passwordForm(status = 200, production = false) {
  const message = {
    400: "Scegli una password diversa di almeno 20 caratteri e ripetila nel campo di conferma.",
    401: "La password attuale non è corretta.",
    403: "Apri questa pagina direttamente dal pannello e riprova.",
    409: "La password è già stata cambiata. Accedi di nuovo.",
    429: "Troppi tentativi. Riprova tra qualche minuto.",
    503: "Il servizio non è disponibile. Riprova.",
  }[status];
  return page(
    "Cambia password",
    `${message ? `<p role="alert">${message}</p>` : ""}
<p>Il cambio di password scollega le sessioni precedenti.</p>
<form method="post" action="${passwordPath}">
<label for="currentPassword">Password attuale</label>
<input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" required maxlength="256">
<label for="newPassword">Nuova password</label>
<input id="newPassword" name="newPassword" type="password" autocomplete="new-password" required minlength="${minOwnerPasswordLength}" maxlength="256">
<label for="confirmPassword">Ripeti la nuova password</label>
<input id="confirmPassword" name="confirmPassword" type="password" autocomplete="new-password" required minlength="${minOwnerPasswordLength}" maxlength="256">
<button type="submit">Aggiorna password</button></form>
<p><a href="${home}">Torna alla home</a></p>`,
    status,
    production,
  );
}

function signature(env, data, revision, production) {
  const signingKey = revision
    ? env.OWNER_PUSH_STORAGE_KEY
    : env.OWNER_PANEL_SECRET;
  const purpose = revision
    ? "owner-session/v2\n" + revision
    : "owner-session/v1";
  return createHmac("sha256", signingKey)
    .update(
      (production ? "ppa/production/" : "ppa/staging/") +
        purpose +
        "\n" +
        env.OWNER_PANEL_ORIGIN +
        "\n" +
        data,
    )
    .digest("base64url");
}

function authenticatedSessionSignature(env, data, production) {
  return createHmac("sha256", env.OWNER_PUSH_STORAGE_KEY)
    .update(
      `ppa/${production ? "production" : "staging"}/owner-session/v3\n${env.OWNER_PANEL_ORIGIN}\n${data}`,
    )
    .digest("base64url");
}

function presentedCookie(request, production) {
  const header = request.headers.get("Cookie") ?? "";
  if (header.length > 8192) return null;
  const prefix = (production ? productionCookieName : cookieName) + "=";
  const cookies = header.split(";").map((part) => part.trim());
  const matches = cookies.filter((part) => part.startsWith(prefix));
  return matches.length === 1 ? matches[0].slice(prefix.length) : null;
}

function parseSession(token, env, production) {
  if (!token || token.length > 160) return null;
  const authenticated = authenticatedSessionFields.exec(token);
  const parsed = authenticated ?? sessionFields.exec(token);
  if (!parsed) return null;
  const [, expires, id, marker, signed] = parsed;
  const second = Math.floor(Date.now() / 1000);
  const expiration = Number(expires);
  if (expiration <= second || expiration > second + lifetime) return null;
  if (authenticated) {
    const expected = authenticatedSessionSignature(
      env,
      `${expires}.${id}.${marker}`,
      production,
    );
    return sameSecret(signed, expected)
      ? { revision: marker === "bootstrap" ? null : marker }
      : null;
  }
  // Keep existing sessions valid during the transition. Once their full
  // lifetime has elapsed, the deployment can disable this legacy lookup.
  const cutoff = env.OWNER_SESSION_LEGACY_UNTIL;
  if (cutoff && !(Date.parse(cutoff) > Date.now())) return null;
  return { data: expires + "." + id, mac: marker };
}

function hasSession(parsed, env, revision, production) {
  if ("revision" in parsed) return parsed.revision === revision;
  return sameSecret(
    parsed.mac,
    signature(env, parsed.data, revision, production),
  );
}

function validFormPost(request, url) {
  return (
    request.headers.get("Origin") === url.origin &&
    request.headers.get("Content-Type")?.split(";")[0] ===
      "application/x-www-form-urlencoded"
  );
}

function methodNotAllowed() {
  return new Response("Metodo non consentito", {
    status: 405,
    headers: { ...privateHeaders, Allow: "GET, POST" },
  });
}

async function readForm(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 8192) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

function source(request) {
  const address = request.headers.get("CF-Connecting-IP") ?? "";
  return /^[a-f0-9:.]{1,64}$/i.test(address) ? address : "local";
}

function readBasicPassword(request) {
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Basic ") || header.length > 2048) return null;
  const value = Buffer.from(header.slice(6), "base64").toString("utf8");
  return value.startsWith("owner:") && value.length > 6 ? value.slice(6) : null;
}

async function credentialResponse(env, operation, data) {
  try {
    const result = await requestStagePassword(env, operation, data);
    if (!result.ok)
      return {
        status: [400, 401, 409, 429].includes(result.status)
          ? result.status
          : 503,
      };
    const body = await result.json();
    if (body.revision === null || /^[a-f0-9-]{36}$/.test(body.revision))
      return { status: 200, revision: body.revision };
  } catch {}
  return { status: 503 };
}

function sessionCookie(env, revision, production) {
  const expiry = Math.floor(Date.now() / 1000) + lifetime;
  const payload = `${expiry}.${crypto.randomUUID()}.${revision ?? "bootstrap"}`;
  const name = production ? productionCookieName : cookieName;
  return `${name}=v3.${payload}.${authenticatedSessionSignature(env, payload, production)}; Max-Age=${lifetime}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

async function signIn(request, url, env, production) {
  if (request.method === "GET")
    return loginForm(returnTo(url.searchParams.get("next")), 200, production);
  if (request.method !== "POST") return methodNotAllowed();
  if (!validFormPost(request, url))
    return page(
      "Accesso da riprovare",
      `<p><a href="${access}">Apri il modulo di accesso</a></p>`,
      403,
      production,
    );
  const form = await readForm(request);
  const target = returnTo(form?.get("next"));
  if (
    form?.size !== 3 ||
    form.getAll("next").length !== 1 ||
    form.get("username") !== "owner" ||
    !form.get("password")
  )
    return loginForm(target, 401, production);
  const auth = await credentialResponse(env, "verify", {
    password: form.get("password"),
    source: source(request),
  });
  if (auth.status !== 200)
    return loginForm(
      target,
      auth.status === 400 ? 401 : auth.status,
      production,
    );
  return redirect(target, {
    "Set-Cookie": sessionCookie(env, auth.revision, production),
  });
}

async function changePassword(request, url, env, production) {
  if (request.method === "GET") return passwordForm(200, production);
  if (request.method !== "POST") return methodNotAllowed();
  if (!validFormPost(request, url)) return passwordForm(403, production);
  const form = await readForm(request);
  const currentPassword = form?.get("currentPassword");
  const newPassword = form?.get("newPassword");
  if (
    form?.size !== 3 ||
    !currentPassword ||
    !newPassword ||
    newPassword !== form.get("confirmPassword")
  )
    return passwordForm(400, production);
  const changed = await credentialResponse(env, "change", {
    password: currentPassword,
    newPassword,
    source: source(request),
  });
  if (changed.status !== 200) return passwordForm(changed.status, production);

  // Close authenticated monitor streams opened under the previous credential.
  if (!production)
    try {
      const ns = env.OWNER_PUSH_REGISTRY;
      await ns
        .get(ns.idFromName("owner-push:monitor"))
        .fetch("https://owner-push.internal/monitor/reset-streams", {
          method: "POST",
        });
    } catch {}
  const done = page(
    "Password aggiornata",
    `<p>Usa la nuova password al prossimo accesso dagli altri dispositivi.</p><p><a href="${home}">Torna alla home</a></p>`,
    200,
    production,
  );
  done.headers.set(
    "Set-Cookie",
    sessionCookie(env, changed.revision, production),
  );
  return done;
}

// Keep Basic access for existing tools. Browser cookies are verified at the
// dedicated staging edge and adapted to the existing private routes and DOs.
export async function stageOwnerAccess(request, url, env) {
  if (url.protocol !== "https:" || !ownerPanelEnabled(env))
    return stageMissingPage();
  return ownerAccess(request, url, env, false);
}

export async function productionOwnerAccess(request, url, env) {
  if (
    url.protocol !== "https:" ||
    url.origin !== env.OWNER_PANEL_ORIGIN ||
    env.OWNER_PORTAL_MODE !== "production" ||
    !env.OWNER_PUSH_REGISTRY ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(env.OWNER_PUSH_STORAGE_KEY ?? "") ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(env.OWNER_PANEL_SECRET ?? "") ||
    env.OWNER_PANEL_SECRET === env.OWNER_PUSH_STORAGE_KEY
  )
    return page("Pannello non disponibile", "", 503, true);
  return ownerAccess(request, url, env, true);
}

async function ownerAccess(request, url, env, production) {
  const path = url.pathname;
  if (path === "/" && request.method === "GET") return redirect(home);
  if (path === access) return signIn(request, url, env, production);
  const pageRoute = privatePage(path);
  if (
    !pageRoute &&
    !path.startsWith(home + "push/") &&
    !privateServices.has(path) &&
    !(production && path === home + "status")
  )
    return request;
  const parsed = parseSession(
    presentedCookie(request, production),
    env,
    production,
  );
  const session = parsed && (await credentialResponse(env, "state"));
  let authenticated =
    session?.status === 200 &&
    hasSession(parsed, env, session.revision, production);
  const password = !production && !authenticated && readBasicPassword(request);
  if (password) {
    const result = await credentialResponse(env, "verify", {
      password,
      source: source(request),
    });
    authenticated = result.status === 200;
  }
  if (!authenticated) {
    if (
      pageRoute &&
      request.method === "GET" &&
      !request.headers.has("X-Owner-Panel-State")
    )
      return redirect(access + "?next=" + encodeURIComponent(path));
    return new Response("Accedi di nuovo al pannello.", {
      status: 401,
      headers: privateHeaders,
    });
  }
  if (path === passwordPath)
    return changePassword(request, url, env, production);
  const headers = new Headers(request.headers);
  headers.delete("Cookie");
  if (production) headers.delete("Authorization");
  else
    headers.set(
      "Authorization",
      "Basic " + btoa("owner:" + env.OWNER_PANEL_SECRET),
    );
  return new Request(request, { headers });
}
