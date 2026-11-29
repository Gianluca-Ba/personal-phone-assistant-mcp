// Test-only metadata origin. The Worker's public issuer, token endpoint and
// consent logic remain the ordinary Auth implementation in local workerd.
export {
  AuthServer as default,
  AuthServer,
  OAuthStepUpState,
} from "../../workers/auth/src/index";

const clientId = "https://client.example/oauth/metadata.json";
globalThis.fetch = async (input) => {
  if (new Request(input).url !== clientId)
    throw Error("UNEXPECTED_FIXTURE_EGRESS");
  return Response.json({
    client_id: clientId,
    client_name: "Multi-session client",
    redirect_uris: [
      "https://client.example/callback",
      "https://client.example/other/callback",
    ],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
};
