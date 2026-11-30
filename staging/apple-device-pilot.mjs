// Optional named service binding for a separately authorized physical iPhone test.
// The published staging simulator has no binding to this entrypoint.
import { WorkerEntrypoint } from "cloudflare:workers";
import { applePushEndpoint } from "../workers/voice/src/owner-push-delivery.mjs";

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};

export class AppleDevicePilot extends WorkerEntrypoint {
  async fetch(request) {
    if (
      this.env.APPLE_DEVICE_PILOT_ENABLED !== "one-owner-test" ||
      request.method !== "POST" ||
      !applePushEndpoint(request.url) ||
      request.headers.get("TTL") !== "0" ||
      request.headers.get("Content-Encoding") !== "aes128gcm" ||
      request.headers.get("Urgency") !== "high" ||
      !request.headers.get("Authorization")?.startsWith("vapid ")
    )
      return new Response(null, { status: 403 });
    const data = await request.arrayBuffer();
    if (data.byteLength < 100 || data.byteLength > 4096)
      return new Response(null, { status: 400 });
    const headers = new Headers();
    for (const name of [
      "TTL",
      "Content-Encoding",
      "Urgency",
      "Authorization",
      "Content-Type",
    ]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const result = await fetch(request.url, {
      method: "POST",
      headers,
      body: data,
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    await result.body?.cancel();
    return new Response(null, { status: result.status });
  }
}
