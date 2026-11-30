import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";

interface Env {
  OAUTH_KV: KVNamespace;
}

const issuer =
  "https://personal-phone-assistant-auth.barsaglini-gianluca.workers.dev";
const resource =
  "https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp";
const redirectUri = "https://client.example/callback";
const provider = new OAuthAuthorizationServer<Env>({
  issuer,
  resources: [resource],
  scopesSupported: ["calls:read", "calls:execute", "offline_access"],
  accessTokenTTL: 300,
  refreshTokenTTL: 2592000,
});

// This isolated test worker creates synthetic representations of grants written
// before offline authorization and consent-session ids were enforced.
export default class LegacyGrants extends WorkerEntrypoint<Env> {
  async issue(scope: string[], existingClientId?: string) {
    const api = provider.getOAuthApi(this.env);
    const clientId =
      existingClientId ??
      (
        await api.createClient({
          redirectUris: [redirectUri],
          tokenEndpointAuthMethod: "none",
        })
      ).clientId;
    const verifier = "b".repeat(64);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier),
    );
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const { redirectTo } = await api.completeAuthorization({
      request: {
        responseType: "code",
        clientId,
        redirectUri,
        scope,
        state: "",
        resource,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
      },
      userId: "owner",
      metadata: {},
      scope,
      props: { userId: "owner", version: "1" },
      revokeExistingGrants: false,
    });
    const code = new URL(redirectTo).searchParams.get("code");
    if (!code) throw new Error("Fixture did not issue an authorization code");
    const response = await provider.fetch(
      new Request(issuer + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
          resource,
        }),
      }),
      this.env,
      this.ctx,
    );
    if (!response.ok) throw new Error("Fixture could not exchange the code");
    return {
      ...((await response.json()) as {
        access_token: string;
        refresh_token: string;
      }),
      clientId,
    };
  }
}
