import {
  issueOutboundOwnerProof,
  outboundOwnerApprovalId,
  outboundOwnerProofConfigured,
} from "../../security/outbound-consent.mjs";

const dateFormat = new Intl.DateTimeFormat("it-IT", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Tokyo",
});

function escape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function page(title, content, status = 200) {
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0a5b52"><title>${title}</title>
<style>
:root{color:#192f2d;background:#f8f7f3;font:1rem/1.5 system-ui}
main{max-width:38rem;margin:2rem auto;padding:0 1rem}
a{color:#0a5b52}
dl{padding:1rem;background:#fff;border:1px solid #bec9c2;border-radius:.65rem}
dt{font-weight:700}dd{margin:0 0 .65rem;overflow-wrap:anywhere;white-space:pre-wrap}
dd:last-child{margin-bottom:0}
button{padding:.75rem 1rem;color:#fff;background:#0a5b52;border:0;border-radius:.45rem;font:inherit;cursor:pointer}
:focus-visible{outline:3px solid #a85c1b;outline-offset:2px}
</style></head><body><main><p><a href="/owner/">Torna al pannello</a></p><h1>${title}</h1>${content}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow",
      },
    },
  );
}

async function submittedDigest(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > 256) {
      void reader.cancel();
      return null;
    }
    body += decoder.decode(part.value, { stream: true });
  }
  const form = new URLSearchParams(body + decoder.decode());
  const digest = form.get("digest");
  return form.size === 1 && /^[0-9a-f]{64}$/.test(digest ?? "") ? digest : null;
}

// Called only after productionOwnerAccess has authenticated the same-origin session.
export async function routeOutboundApproval(request, url, env) {
  const id = outboundOwnerApprovalId(url.pathname);
  if (!id) return null;
  if (
    !env.MCP_OWNER_APPROVAL ||
    !outboundOwnerProofConfigured(env.OUTBOUND_OWNER_PROOF_SECRET)
  )
    return page("Conferma non disponibile", "<p>Riprova tra poco.</p>", 503);
  if (request.method !== "GET" && request.method !== "POST")
    return page("Metodo non consentito", "", 405);
  if (
    request.method === "POST" &&
    (request.headers.get("Origin") !== url.origin ||
      request.headers.get("Content-Type")?.split(";")[0] !==
        "application/x-www-form-urlencoded")
  )
    return page(
      "Conferma rifiutata",
      "<p>Riapri la richiesta dal pannello.</p>",
      403,
    );

  try {
    const submitted =
      request.method === "POST" ? await submittedDigest(request) : null;
    if (request.method === "POST" && !submitted)
      return page("Conferma non valida", "<p>Riapri la richiesta.</p>", 400);
    const snapshot = await env.MCP_OWNER_APPROVAL.describeOutboundApproval(id);
    if (!snapshot || snapshot.id !== id)
      return page(
        "Richiesta non disponibile",
        "<p>La richiesta è scaduta, conclusa o non più valida.</p>",
        404,
      );
    if (request.method === "POST") {
      if (submitted !== snapshot.request_digest)
        return page(
          "Richiesta cambiata",
          "<p>Riapri la richiesta e verifica i dati.</p>",
          409,
        );
      const proof = await issueOutboundOwnerProof(
        env.OUTBOUND_OWNER_PROOF_SECRET,
        snapshot,
      );
      const recorded = await env.MCP_OWNER_APPROVAL.recordOutboundApproval(
        id,
        submitted,
        proof,
      );
      if (!recorded)
        return page(
          "Conferma non registrata",
          "<p>Riapri la richiesta.</p>",
          409,
        );
      return page(
        "Conferma registrata",
        "<p>Torna in ChatGPT per avviare questa chiamata entro cinque minuti. Se la richiesta scade prima, vale la sua scadenza.</p>",
      );
    }

    return page(
      "Conferma la chiamata in uscita",
      `<dl><dt>Numero</dt><dd>${escape(snapshot.destination)}</dd>
<dt>Lingua</dt><dd>${escape(snapshot.language)}</dd><dt>Obiettivo e istruzioni</dt><dd>${escape(snapshot.instructions)}</dd>
<dt>Scadenza della richiesta</dt><dd>${dateFormat.format(snapshot.expires_at)} JST</dd></dl>
<p>La conferma autorizza soltanto questa chiamata. L’avvio avviene da ChatGPT.</p>
<form method="post" action="${escape(url.pathname)}">
<input type="hidden" name="digest" value="${escape(snapshot.request_digest)}">
<button type="submit">Autorizza questa chiamata</button></form>`,
    );
  } catch {
    return page(
      "Conferma non disponibile",
      "<p>Riapri la richiesta e riprova.</p>",
      503,
    );
  }
}
