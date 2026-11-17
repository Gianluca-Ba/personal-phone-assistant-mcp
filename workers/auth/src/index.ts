import { OAuthStepUpState, stepUpKey } from "./step-up";
export { OAuthStepUpState } from "./step-up";
import {
  AuthorizationError,
  OAuthAuthorizationServer,
  OAuthError,
  type AuthRequest,
} from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";
const ISSUER =
  "https://personal-phone-assistant-auth.barsaglini-gianluca.workers.dev";
const RESOURCE =
  "https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp";
interface Env {
  OAUTH_KV: KVNamespace;
  OWNER_LOGIN_SECRET: string;
  OWNER_TOKEN_VERSION: string;
  LOGIN_LIMITER: RateLimit;
  OAUTH_STEP_UP: DurableObjectNamespace<OAuthStepUpState>;
}
const scopes = ["calls:read", "calls:write", "calls:execute", "offline_access"];
const grantFailureReasons = new Map<string, ReadonlySet<string>>([
  [
    "authorization-code-grant",
    new Set([
      "client_mismatch",
      "code_malformed",
      "code_mismatch",
      "code_replayed",
      "code_verifier_mismatch",
      "grant_not_found",
      "pkce_method_invalid",
      "redirect_uri_invalid",
      "redirect_uri_mismatch",
    ]),
  ],
  [
    "refresh-token-grant",
    new Set([
      "client_mismatch",
      "grant_not_found",
      "refresh_token_expired",
      "refresh_token_malformed",
      "refresh_token_mismatch",
    ]),
  ],
  [
    "resource-indicator",
    new Set(["grant_audience_unbound", "legacy_grant_unbound"]),
  ],
  ["token-exchange-callback", new Set(["scope_step_up_required"])],
]);
const provider = new OAuthAuthorizationServer<Env>({
  issuer: ISSUER,
  resources: [RESOURCE],
  scopesSupported: scopes,
  clientIdMetadataDocumentEnabled: true,
  clientRegistrationEndpoint: "/oauth/register",
  accessTokenTTL: 300,
  refreshTokenTTL: 2592000,
  onError({ code, status, internal }) {
    if (code !== "invalid_grant" || status !== 400) return;
    const { category, reason } = internal;
    const knownFailure = grantFailureReasons.get(category)?.has(reason);
    // Report only static provider reason codes. Descriptions, request fields
    // and internal details are not safe diagnostic data.
    console.info(
      JSON.stringify({
        event: "oauth_invalid_grant",
        status,
        category: knownFailure ? category : "unclassified",
        reason: knownFailure ? reason : "unclassified",
      }),
    );
  },
  async tokenExchangeCallback(options) {
    const key = await stepUpKey(
      options.userId,
      options.clientId,
      options.resource,
    );
    const state = options.env.OAUTH_STEP_UP.get(
      options.env.OAUTH_STEP_UP.idFromName(key),
    );
    if (options.grantType === "authorization_code") {
      // A fresh owner consent has happened. Preserve only its approved scopes.
      await state.clear();
    } else if (
      options.grantType === "refresh_token" &&
      (await state.requiresConsent(options.scope))
    ) {
      // SDK clients may refresh WITHOUT passing the requested step-up scopes.
      // A successful read-only refresh would cause a 403 retry loop. invalid_grant
      // makes the provider revoke this grant and the client open fresh consent.
      throw new OAuthError("invalid_grant", {
        description:
          "Fresh owner authorization is required for additional scopes",
        internal: {
          category: "token-exchange-callback",
          reason: "scope_step_up_required",
        },
      });
    }
  },
});
const escape = (v: string) =>
  v.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
async function equal(a: string, b: string) {
  const digest = (s: string) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return (
    new Uint8Array(x).reduce((v, n, i) => v | (n ^ new Uint8Array(y)[i]), 0) ===
    0
  );
}
function page(body: string, cookie?: string, redirectUri?: string) {
  const redirect = redirectUri ? new URL(redirectUri) : undefined;
  const redirectSource = redirect
    ? redirect.origin === "null"
      ? redirect.protocol
      : redirect.origin
    : "";
  return new Response(
    `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Personal Phone Assistant</title><body><h1>Collega il tuo assistente telefonico</h1>${body}</body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": `default-src 'none'; form-action 'self' ${redirectSource}; frame-ancestors 'none'; base-uri 'none'`,
        ...(cookie ? { "Set-Cookie": cookie } : {}),
      },
    },
  );
}
async function authorize(request: Request, env: Env) {
  if (
    !env.OWNER_LOGIN_SECRET ||
    env.OWNER_LOGIN_SECRET.length < 32 ||
    !env.OWNER_TOKEN_VERSION
  )
    return new Response("Owner authentication not configured", { status: 503 });
  const oauth = provider.getOAuthApi(env);
  if (request.method === "GET") {
    let auth: AuthRequest;
    try {
      auth = await oauth.parseAuthRequest(request);
    } catch (e) {
      if (e instanceof AuthorizationError)
        return e.redirectTo
          ? Response.redirect(e.redirectTo, 302)
          : new Response(e.description, { status: 400 });
      throw e;
    }
    if (auth.scope.some((s) => !scopes.includes(s)))
      return new Response("Unsupported scope", { status: 400 });
    const consent = await oauth.beginConsent(auth);
    const nonce = consent.handle;
    const client = await oauth.describeConsent(auth);
    return page(
      `<p>Client: ${escape(client.clientName)}</p><p>Destinazione dell’autorizzazione: <strong>${escape(client.redirectHost)}</strong></p><p>${client.clientDomain ? "Dominio verificato del client: " + escape(client.clientDomain) : "Il nome del client è dichiarato dal client e non è verificato."}</p>${client.redirectIsLoopback ? "<p>La destinazione è un’app locale: verifica quale applicazione stai autorizzando.</p>" : ""}<p>Permessi: ${escape(auth.scope.join(", "))}. calls:read consulta i dati privati; calls:write prepara richieste; calls:execute permette di richiedere la conferma per avviare una telefonata a pagamento. L’avvio richiede sempre un clic separato del proprietario.</p><form method="post"><input type="hidden" name="nonce" value="${nonce}"><label>Segreto proprietario <input type="password" name="secret" required autocomplete="current-password" maxlength="256"></label><button type="submit">Autorizza accesso</button></form>`,
      consent.headers.get("Set-Cookie")!,
      auth.redirectUri,
    );
  }
  if (request.method !== "POST")
    return new Response("Method not allowed", { status: 405 });
  if (request.headers.get("Origin") !== ISSUER)
    return new Response("Forbidden", { status: 403 });
  const limited = await env.LOGIN_LIMITER.limit({
    key: request.headers.get("CF-Connecting-IP") ?? "unknown",
  });
  if (!limited.success) return new Response("Try again later", { status: 429 });
  if (Number(request.headers.get("Content-Length") ?? 0) > 4096)
    return new Response("Too large", { status: 413 });
  const body = await request.text();
  if (body.length > 4096) return new Response("Too large", { status: 413 });
  const form = new URLSearchParams(body),
    nonce = form.get("nonce") ?? "";
  if (!(await equal(form.get("secret") ?? "", env.OWNER_LOGIN_SECRET)))
    return new Response("Invalid credentials", { status: 403 });
  let approved;
  try {
    approved = await oauth.approveConsent(request, nonce);
  } catch (error) {
    if (error instanceof AuthorizationError)
      return new Response(
        "Invalid consent: reload the authorization page and allow first-party cookies.",
        { status: 403 },
      );
    throw error;
  }
  const result = await oauth.completeAuthorization({
    request: approved.request,
    userId: "owner",
    metadata: {},
    scope: approved.request.scope,
    props: { userId: "owner", version: env.OWNER_TOKEN_VERSION },
  });
  const headers = new Headers(approved.headers);
  headers.set("Location", result.redirectTo);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}
export class AuthServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    try {
      if (new URL(request.url).pathname === "/confirm")
        return new Response("Web approval removed", { status: 410 });
      return new URL(request.url).pathname === "/authorize"
        ? await authorize(request, this.env)
        : await provider.fetch(request, this.env, this.ctx);
    } catch {
      return new Response("Authorization service unavailable", { status: 503 });
    }
  }
  async requireScopeUpgrade(resource: string, token: string, scopes: string[]) {
    const validated = await provider.validateToken(resource, token, this.env);
    if (
      !validated ||
      validated.userId !== "owner" ||
      validated.props?.version !== this.env.OWNER_TOKEN_VERSION ||
      resource !== RESOURCE
    )
      throw new Error("INVALID_STEP_UP_IDENTITY");
    if (
      !scopes.length ||
      scopes.some(
        (s) => !["calls:read", "calls:write", "calls:execute"].includes(s),
      )
    )
      throw new Error("INVALID_STEP_UP_SCOPES");
    if (scopes.every((s) => validated.scope.includes(s))) return;
    const key = await stepUpKey(validated.userId, validated.clientId, resource);
    await this.env.OAUTH_STEP_UP.get(
      this.env.OAUTH_STEP_UP.idFromName(key),
    ).requireConsent(scopes);
  }
  validateToken(resource: string, token: string) {
    return provider.validateToken(resource, token, this.env);
  }
}
export default AuthServer;
