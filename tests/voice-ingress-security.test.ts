import { describe, expect, it } from "vitest";

const { default: voice, VoiceSession } = await import(
  new URL("../workers/voice/src/index.mjs", import.meta.url).href
);
const { readBoundedBody } = await import(
  new URL("../workers/security/read-bounded-body.mjs", import.meta.url).href
);

function chunked(path: string, ...chunks: Uint8Array[]) {
  const stream = new ReadableStream({
    start(controller) {
      for (const bytes of chunks) controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Request("https://voice.fixture.invalid" + path, {
    method: "POST",
    body: stream,
    duplex: "half",
  } as RequestInit);
}

describe("Voice ingress and retention controls", () => {
  it("decodes a UTF-8 code point divided across chunks without altering signed text", async () => {
    const encoded = new TextEncoder().encode("声");
    const request = chunked("/insights", encoded.slice(0, 2), encoded.slice(2));
    expect(await readBoundedBody(request, encoded.length)).toBe("声");
  });

  it("rejects an oversized stream even when no length header is available", async () => {
    const previous = new Uint8Array(131072);
    const request = chunked(
      "/webhooks/telnyx",
      previous,
      previous,
      Uint8Array.of(1),
    );
    expect(request.headers.get("Content-Length")).toBeNull();
    expect((await voice.fetch(request, {})).status).toBe(413);
  });

  it("schedules erasure even when guarded registration fails during prewarm", async () => {
    const events: string[] = [];
    const env = {
      VOICE_EXECUTION_ENABLED: "true",
      PREWARM_BEFORE_DIAL: "true",
      EXTERNAL_STT: "true",
      CONTROLLED_FAREWELL: "true",
      VOICE_CONTROL_API_SECRET: "fixture-only-voice-control-secret",
      TELNYX_API_KEY: "offline",
      TELNYX_PUBLIC_KEY: "offline",
      OUTBOUND_ASSISTANT_ID: "offline",
      OUTBOUND_ASSISTANT_VERSION: "offline",
      OUTBOUND_FROM: "offline",
      VOICE_APP_ID: "offline",
      VOICE_ORIGIN: "https://voice.fixture.invalid",
    };
    const session = new VoiceSession(
      {
        storage: {
          setAlarm: async (when: number) => {
            expect(when).toBeGreaterThan(Date.now());
            events.push("cleanup");
          },
          put: async (key: string) => {
            expect(key).toBe("registration_failure");
            events.push("failure");
          },
        },
      },
      env,
    );
    session.bridge.register = async () => {
      events.push("prewarm");
      throw new Error("offline prewarm fixture");
    };
    const response = await session.fetch(
      new Request(env.VOICE_ORIGIN + "/register", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.VOICE_CONTROL_API_SECRET },
        body: "{}",
      }),
    );
    expect(response.status).toBe(503);
    expect(events).toEqual(["cleanup", "prewarm", "failure"]);
  });
});
