import {
  consentDocument,
  errorDocument,
  consentJs,
  consentCss,
} from "./consent-ui";
import { OAuthStepUpState, stepUpKey } from "./step-up";
export { OAuthStepUpState } from "./step-up";
import {
  AuthorizationError,
  GrantType,
  OAuthAuthorizationServer,
  OAuthError,
  type AuthRequest,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";
const ISSUER =
  "https://personal-phone-assistant-auth.barsaglini-gianluca.workers.dev";
const RESOURCE =
  "https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp";
const REGISTRATION_ENDPOINT = "/oauth/register";
const CONSENT_FORM_LIMIT = 4096;
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
const EXECUTION_REFRESH_TOKEN_TTL = 24 * 60 * 60;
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
  [
    "token-exchange-callback",
    new Set([
      "scope_step_up_required",
      "owner_version_changed",
      "offline_access_required",
    ]),
  ],
]);
const legacyConsentSession = (grantId: string) => `grant:${grantId}`;
const provider = new OAuthAuthorizationServer<Env>({
  issuer: ISSUER,
  resources: [RESOURCE],
  scopesSupported: scopes,
  clientIdMetadataDocumentEnabled: true,
  clientRegistrationEndpoint: REGISTRATION_ENDPOINT,
  accessTokenTTL: 300,
  refreshTokenTTL: 0,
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
    if (
      !options.env.OWNER_TOKEN_VERSION ||
      options.props?.version !== options.env.OWNER_TOKEN_VERSION
    ) {
      throw new OAuthError("invalid_grant", {
        description: "Owner authorization has changed. Reconnect the app.",
        internal: {
          category: "token-exchange-callback",
          reason: "owner_version_changed",
        },
      });
    }
    const offlineAccess = options.scope.includes("offline_access");
    if (options.grantType === GrantType.AUTHORIZATION_CODE)
      return {
        refreshTokenTTL: !offlineAccess
          ? 0
          : options.scope.includes("calls:execute")
            ? EXECUTION_REFRESH_TOKEN_TTL
            : REFRESH_TOKEN_TTL,
      };
    if (options.grantType !== GrantType.REFRESH_TOKEN) return;
    if (!offlineAccess) {
      // The provider revokes only this authorization grant on invalid_grant.
      throw new OAuthError("invalid_grant", {
        description: "Offline access was not authorized. Reconnect the app.",
        internal: {
          category: "token-exchange-callback",
          reason: "offline_access_required",
        },
      });
    }
    const key = await stepUpKey(
      options.userId,
      options.clientId,
      options.resource,
      options.props?.consentSession || legacyConsentSession(options.grantId),
    );
    const state = options.env.OAUTH_STEP_UP.get(
      options.env.OAUTH_STEP_UP.idFromName(key),
    );
    if (await state.requiresConsent(options.scope)) {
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
async function equal(a: string, b: string) {
  const digest = (s: string) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return (
    new Uint8Array(x).reduce((v, n, i) => v | (n ^ new Uint8Array(y)[i]), 0) ===
    0
  );
}
function page(
  html: string,
  cookie?: string,
  redirectUri?: string,
  status = 200,
) {
  const redirect = redirectUri ? new URL(redirectUri) : undefined;
  const redirectSource = redirect
    ? redirect.origin === "null"
      ? redirect.protocol
      : redirect.origin
    : "";
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self' ${redirectSource}; frame-ancestors 'none'; base-uri 'none'`,
      ...(cookie ? { "Set-Cookie": cookie } : {}),
    },
  });
}
function consentError(
  request: Request,
  message: string,
  status: number,
  retryPassword = false,
) {
  if (request.headers.get("Accept") === "application/json")
    return Response.json(
      { message, retryPassword },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  const url = new URL(request.url);
  // Native form POSTs to its original authorization URL. A fresh GET starts
  // a new SDK consent transaction and never resubmits a password.
  return page(
    errorDocument(message, url.searchParams.has("client_id")),
    undefined,
    undefined,
    status,
  );
}
async function readConsentForm(request: Request) {
  if (Number(request.headers.get("Content-Length")) > CONSENT_FORM_LIMIT)
    return null;
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return new URLSearchParams(body + decoder.decode());
      size += part.value.byteLength;
      if (size > CONSENT_FORM_LIMIT) {
        void reader.cancel().catch(() => {});
        return null;
      }
      body += decoder.decode(part.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
async function canOfferOfflineAccess(oauth: OAuthHelpers, auth: AuthRequest) {
  return (
    !auth.scope.includes("offline_access") &&
    !!(await oauth.lookupClient(auth.clientId))?.grantTypes?.includes(
      "refresh_token",
    )
  );
}

async function authorize(request: Request, env: Env) {
  if (
    !env.OWNER_LOGIN_SECRET ||
    env.OWNER_LOGIN_SECRET.length < 32 ||
    !env.OWNER_TOKEN_VERSION
  )
    return consentError(
      request,
      "Servizio di accesso temporaneamente indisponibile.",
      503,
    );
  const oauth = provider.getOAuthApi(env);
  if (request.method === "GET") {
    let auth: AuthRequest;
    try {
      auth = await oauth.parseAuthRequest(request);
    } catch (e) {
      if (e instanceof AuthorizationError)
        return e.redirectTo
          ? Response.redirect(e.redirectTo, 302)
          : consentError(
              request,
              "Richiesta di collegamento non valida. Riparti dall’app.",
              400,
            );
      throw e;
    }
    if (auth.scope.some((s) => !scopes.includes(s)))
      return consentError(
        request,
        "Questa app ha richiesto un permesso sconosciuto.",
        400,
      );
    const consent = await oauth.beginConsent(auth);
    const nonce = consent.handle;
    const client = await oauth.describeConsent(auth);
    return page(
      consentDocument(
        client,
        auth.scope,
        nonce,
        await canOfferOfflineAccess(oauth, auth),
      ),
      consent.headers.get("Set-Cookie")!,
      auth.redirectUri,
    );
  }
  if (request.method !== "POST")
    return new Response("Method not allowed", { status: 405 });
  if (request.headers.get("Origin") !== ISSUER)
    return consentError(
      request,
      "L’origine della richiesta non è valida. Riapri il collegamento dall’app.",
      403,
    );
  const limited = await env.LOGIN_LIMITER.limit({
    key: request.headers.get("CF-Connecting-IP") ?? "unknown",
  });
  if (!limited.success)
    return consentError(
      request,
      "Troppi tentativi. Attendi un minuto e riprova.",
      429,
    );
  const contentType = request.headers.get("Content-Type")?.split(";", 1)[0];
  if (contentType?.trim().toLowerCase() !== "application/x-www-form-urlencoded")
    return consentError(
      request,
      "Il formato della richiesta non è valido. Riparti dall’app.",
      415,
    );
  const form = await readConsentForm(request);
  if (!form)
    return consentError(
      request,
      "La richiesta è troppo grande. Riparti dall’app.",
      413,
    );
  const nonce = form.get("nonce") ?? "";
  if (!(await equal(form.get("secret") ?? "", env.OWNER_LOGIN_SECRET)))
    return consentError(
      request,
      "Segreto proprietario errato. Controlla il valore e riprova.",
      403,
      true,
    );
  let approved;
  try {
    approved = await oauth.approveConsent(request, nonce);
  } catch (error) {
    if (error instanceof AuthorizationError)
      return consentError(
        request,
        "La sessione di consenso è scaduta o manca il cookie. Consenti i cookie del sito e riprova.",
        403,
      );
    throw error;
  }
  const authorizedScope = [...approved.request.scope];
  if (
    form.get("allow_offline") === "yes" &&
    (await canOfferOfflineAccess(oauth, approved.request))
  )
    authorizedScope.push("offline_access");
  const result = await oauth.completeAuthorization({
    request: approved.request,
    userId: "owner",
    metadata: {},
    scope: authorizedScope,
    props: {
      userId: "owner",
      version: env.OWNER_TOKEN_VERSION,
      consentSession: crypto.randomUUID(),
    },
    revokeExistingGrants: form.get("keep_sessions") !== "yes",
  });
  const headers = new Headers(approved.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  if (request.headers.get("Accept") === "application/json")
    return Response.json({ redirectTo: result.redirectTo }, { headers });
  headers.set("Location", result.redirectTo);
  return new Response(null, { status: 302, headers });
}
export class AuthServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (
        path === "/consent/appearance.css" ||
        path === "/consent/interaction.js"
      ) {
        if (request.method !== "GET")
          return new Response(null, { status: 405 });
        const css = path.endsWith(".css");
        return new Response(css ? consentCss : consentJs, {
          headers: {
            "Content-Type": css
              ? "text/css; charset=utf-8"
              : "text/javascript; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-cache",
          },
        });
      }
      if (path === "/confirm")
        return new Response("Web approval removed", { status: 410 });
      if (
        url.origin === ISSUER &&
        path === REGISTRATION_ENDPOINT &&
        request.method === "POST"
      ) {
        // Separate the registration budget from login attempts.
        const limited = await this.env.LOGIN_LIMITER.limit({
          key: `registration:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`,
        });
        if (!limited.success)
          return Response.json(
            { error: "temporarily_unavailable" },
            {
              status: 429,
              headers: {
                "Retry-After": "60",
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Retry-After",
              },
            },
          );
      }
      return path === "/authorize"
        ? await authorize(request, this.env)
        : await provider.fetch(request, this.env, this.ctx);
    } catch {
      if (new URL(request.url).pathname === "/authorize")
        return consentError(
          request,
          "Il servizio di accesso è temporaneamente indisponibile. Riprova.",
          503,
        );
      return new Response("Authorization service unavailable", { status: 503 });
    }
  }
  async requireScopeUpgrade(resource: string, token: string, scopes: string[]) {
    if (resource !== RESOURCE) throw new Error("INVALID_STEP_UP_IDENTITY");
    const validated = await provider.validateToken(resource, token, this.env);
    if (
      !validated ||
      validated.userId !== "owner" ||
      validated.props?.version !== this.env.OWNER_TOKEN_VERSION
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
    let consentSession = validated.props?.consentSession;
    if (!consentSession) {
      // Older grants lack a consent id. Use the verified grant identity
      // rather than letting every retained session share one step-up marker.
      const legacy = await provider.getOAuthApi(this.env).unwrapToken(token);
      if (!legacy) throw new Error("INVALID_STEP_UP_IDENTITY");
      consentSession = legacyConsentSession(legacy.grantId);
    }
    const key = await stepUpKey(
      validated.userId,
      validated.clientId,
      resource,
      consentSession,
    );
    await this.env.OAUTH_STEP_UP.get(
      this.env.OAUTH_STEP_UP.idFromName(key),
    ).requireConsent(scopes);
  }
  validateToken(resource: string, token: string) {
    return provider.validateToken(resource, token, this.env);
  }
}
export default AuthServer;
