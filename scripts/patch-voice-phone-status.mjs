import { fileURLToPath } from "node:url";

const bodyModule = fileURLToPath(
  new URL("../workers/security/read-bounded-body.mjs", import.meta.url),
);

export function patchVoicePhoneStatus(source) {
  const start = source.indexOf("  async callback(status, duration) {");
  const end = source.indexOf("  async onWebhook(event) {", start);
  if (start < 0 || end <= start || source.includes("this.env.PHONE_STATUS"))
    throw new Error("Unrecognized Voice callback source");
  const previous = source.slice(start, end);
  if (
    !previous.includes('"https://phone.internal/webhooks/outbound-status/"') ||
    !previous.includes("this.context.callback_token")
  )
    throw new Error("Unrecognized Voice callback transport");
  const insertion = `    if (this.env.PHONE_STATUS) {
      const result = await this.env.PHONE_STATUS.updateOutboundStatus({
        request_id: this.context.request_id,
        call_id: this.context.call_id,
        status,
        duration,
        callback_token: this.context.callback_token,
      });
      if (result.status !== 200) throw Error("Status delivery failed");
      return;
    }
`;
  const signature = "  async callback(status, duration) {\n";
  return (
    source.slice(0, start) +
    signature +
    insertion +
    previous.slice(signature.length) +
    source.slice(end)
  );
}

export function patchVoiceIngress(original, modulePath = bodyModule) {
  if (original.includes("VOICE_BOUNDED_INGRESS_V1"))
    throw new Error("Voice ingress patch already applied");
  let source = original;
  function replace(from, to) {
    if (source.split(from).length !== 2)
      throw new Error("Unrecognized Voice ingress patch point");
    source = source.replace(from, to);
  }
  for (const [limit, originalLimit, failure] of [
    ["8192", " ", "Payload too large"],
    ["262144", "\n        ", "Payload too large"],
    ["262144", " ", "Too large"],
  ]) {
    replace(
      `      const raw = await request.text();\n      if (raw.length > ${limit})${originalLimit}return reply({ error: "${failure}" }, 413);`,
      `      const raw = await boundedVoiceBody(request, ${limit});\n      if (typeof raw !== "string") return raw;`,
    );
  }
  replace(
    "const reply = (body, status = 200) => Response.json(body, { status });",
    `const reply = (body, status = 200) => Response.json(body, { status });
// VOICE_BOUNDED_INGRESS_V1
async function boundedVoiceBody(request, limit) {
  try {
    return await readBoundedBody(request, limit);
  } catch (error) {
    return error instanceof RangeError
      ? reply({ error: "Payload too large" }, 413)
      : reply({ error: "Invalid request body" }, 400);
  }
}`,
  );
  replace(
    "        const result = await this.bridge.register(await request.json());\n" +
      "        if (result.ok) await this.state.storage.setAlarm(Date.now() + 86400000);\n" +
      "        return result;",
    "        const payload = await request.json();\n" +
      "        // Registration can persist the request before prewarm succeeds.\n" +
      "        await this.state.storage.setAlarm(Date.now() + 86400000);\n" +
      "        return await this.bridge.register(payload);",
  );
  replace(
    'if (!uuid.test(b.request_id ?? ""))',
    'if (!uuid.test(b?.request_id ?? ""))',
  );
  return (
    "import { readBoundedBody } from " +
    JSON.stringify(modulePath) +
    ";\n" +
    source
  );
}
