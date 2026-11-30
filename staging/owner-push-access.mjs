import { createHmac } from "node:crypto";
import { ownerPanelEnabled } from "../workers/voice/src/owner-clarification.mjs";
import { ownerAuthorized } from "../workers/voice/src/owner-panel.mjs";
import { sameSecret } from "../workers/voice/src/security.mjs";

const home = "/owner/";
const access = home + "accesso";
const callPath =
  /^\/owner\/calls\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const cookieName = "__Host-ppa-owner-stage";
const lifetime = 8 * 60 * 60;
const privateHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function returnTo(path) {
  return path === home || callPath.test(path ?? "") ? path : home;
}

function redirect(path, extra = {}) {
  return new Response(null, {
    status: 303,
    headers: { ...privateHeaders, Location: path, ...extra },
  });
}

function page(title, content, status) {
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
</style></head><body><main><p>Assistente telefonico · Staging</p><h1>${title}</h1>${content}</main></body></html>`,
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

function loginForm(target, incorrect = false) {
  return page(
    "Accedi al pannello",
    `${incorrect ? '<p role="alert">Password non valida. Riprova.</p>' : ""}
<form method="post" action="${access}">
<input type="hidden" name="next" value="${target}">
<input type="hidden" name="username" value="owner" autocomplete="username">
<label for="password">Password di staging</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256">
<button type="submit">Accedi</button></form>`,
    incorrect ? 401 : 200,
  );
}

function signature(env, data) {
  return createHmac("sha256", env.OWNER_PANEL_SECRET)
    .update(
      "ppa/staging/owner-session/v1\n" + env.OWNER_PANEL_ORIGIN + "\n" + data,
    )
    .digest("base64url");
}

function hasSession(request, env) {
  const header = request.headers.get("Cookie") ?? "";
  const prefix = cookieName + "=";
  const cookies = header.split(";").map((part) => part.trim());
  const matches = cookies.filter((part) => part.startsWith(prefix));
  if (matches.length !== 1) return false;
  const token = matches[0].slice(prefix.length);
  const parsed = /^(\d{1,12})\.([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(
    token,
  );
  if (!parsed) return false;
  const [, expires, id, mac] = parsed;
  const second = Math.floor(Date.now() / 1000);
  return (
    Number(expires) > second &&
    Number(expires) <= second + lifetime &&
    sameSecret(mac, signature(env, expires + "." + id))
  );
}

async function signIn(request, url, env) {
  if (request.method === "GET")
    return loginForm(returnTo(url.searchParams.get("next")));
  if (request.method !== "POST")
    return new Response("Metodo non consentito", {
      status: 405,
      headers: { ...privateHeaders, Allow: "GET, POST" },
    });
  if (
    request.headers.get("Origin") !== url.origin ||
    request.headers.get("Content-Type")?.split(";")[0] !==
      "application/x-www-form-urlencoded"
  ) {
    return page(
      "Accesso da riprovare",
      `<p><a href="${access}">Apri il modulo di accesso</a></p>`,
      403,
    );
  }
  const reader = request.body?.getReader();
  if (!reader) return loginForm(home, true);
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 2048) {
      void reader.cancel();
      return loginForm(home, true);
    }
    chunks.push(value);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString());
  const target = returnTo(form.get("next"));
  if (
    form.size !== 3 ||
    form.getAll("next").length !== 1 ||
    form.get("username") !== "owner" ||
    !sameSecret(form.get("password"), env.OWNER_PANEL_SECRET)
  )
    return loginForm(target, true);
  const payload =
    Math.floor(Date.now() / 1000) + lifetime + "." + crypto.randomUUID();
  return redirect(target, {
    "Set-Cookie": `${cookieName}=${payload}.${signature(env, payload)}; Max-Age=${lifetime}; Path=/; HttpOnly; Secure; SameSite=Strict`,
  });
}

// Keep Basic access for existing tools. Browser cookies are verified at the
// dedicated staging edge and adapted to the existing private routes and DOs.
export async function stageOwnerAccess(request, url, env) {
  if (url.protocol !== "https:" || !ownerPanelEnabled(env))
    return stageMissingPage();
  const path = url.pathname;
  if (path === "/" && request.method === "GET") return redirect(home);
  if (path === access) return signIn(request, url, env);
  const pageRoute = path === home || callPath.test(path);
  if (
    !pageRoute &&
    !path.startsWith(home + "push/") &&
    path !== home + "diagnostics/simulated"
  )
    return request;
  if (ownerAuthorized(request, env)) return request;
  if (!hasSession(request, env)) {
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
  const headers = new Headers(request.headers);
  headers.delete("Cookie");
  headers.set(
    "Authorization",
    "Basic " + btoa("owner:" + env.OWNER_PANEL_SECRET),
  );
  return new Request(request, { headers });
}
