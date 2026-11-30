import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createECDH,
  createDecipheriv,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
const { OwnerPushRegistry } = await import(
  new URL("../workers/voice/src/owner-push-registry.mjs", import.meta.url).href
);
const { routeStageDevices } = await import(
  new URL("../staging/owner-push-devices.mjs", import.meta.url).href
);

class Memory {
  entries = new Map<string, any>();
  locked = Promise.resolve();
  async get(key: string) {
    return structuredClone(this.entries.get(key));
  }
  async put(key: string, v: any) {
    this.entries.set(key, structuredClone(v));
  }
  async delete(key: string) {
    return this.entries.delete(key);
  }
  transaction(fn: (x: Memory) => Promise<any>) {
    const result = this.locked.then(() => fn(this));
    this.locked = result.then(
      () => {},
      () => {},
    );
    return result;
  }
}
const b64 = (b: Buffer) => b.toString("base64url");
function makeDevice() {
  const curve = createECDH("prime256v1");
  const p256dh = b64(curve.generateKeys());
  const auth = randomBytes(16);
  return {
    curve,
    auth,
    subscription: {
      endpoint: "https://web.push.apple.com/" + b64(randomBytes(24)),
      expirationTime: null as number | null,
      keys: { p256dh, auth: b64(auth) },
    },
  };
}
function harness() {
  const signer = createECDH("prime256v1");
  const key = signer.generateKeys();
  const sent: Request[] = [];
  const liveEvents: string[] = [];
  let seconds = 1_800_000_000_000;
  const mock = vi.fn(async (r: Request) => {
    sent.push(r);
    return new Response(null, { status: 201 });
  });
  const check = vi.fn(async (url: string, options: any) => {
    liveEvents.push(
      String(new URL(url).pathname) + "/" + options.headers["X-Owner-Decision"],
    );
    return new Response(null, { status: 204 });
  });
  const env: any = {
    OWNER_PUSH_STORAGE_KEY: b64(randomBytes(32)),
    OWNER_PUSH_VAPID_PUBLIC_KEY: b64(key),
    OWNER_PUSH_VAPID_PRIVATE_KEY: b64(
      signer.getPrivateKey().length < 32
        ? Buffer.concat([
            Buffer.alloc(32 - signer.getPrivateKey().length),
            signer.getPrivateKey(),
          ])
        : signer.getPrivateKey(),
    ),
    OWNER_PUSH_VAPID_SUBJECT: "https://owner.example.test/contact",
    OWNER_CLARIFICATION_MODE: "staging",
    OWNER_PUSH_MODE: "staging",
    OWNER_PUSH_SINK: { fetch: mock },
    VOICE_SESSIONS: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: check }),
    },
  };
  const store = new Memory();
  const instance = () => {
    const r = new OwnerPushRegistry({ storage: store }, env);
    r.now = () => seconds;
    return r;
  };
  let registry = instance();
  function api(
    path: string,
    method: string,
    input?: any,
    headers?: Record<string, string>,
  ) {
    return registry.fetch(
      new Request("https://owner-push.internal" + path, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        ...(input == null ? {} : { body: JSON.stringify(input) }),
      }),
    );
  }
  function event() {
    return {
      requestId: crypto.randomUUID(),
      decisionId: crypto.randomUUID(),
      expiresAt: seconds + 30000,
    };
  }
  return {
    env,
    store,
    api,
    sent,
    liveEvents,
    mock,
    check,
    signer,
    event,
    fetch: (request: Request) => registry.fetch(request),
    now: () => seconds,
    advance: (n: number) => {
      seconds += n;
    },
    restart: () => {
      registry = instance();
    },
  };
}

// Independent receiver: Node ECDH/HKDF/AES decryption checks bytes from WebCrypto.
async function readPush(
  request: Request,
  device: ReturnType<typeof makeDevice>,
) {
  const b = Buffer.from(await request.arrayBuffer());
  const salt = b.subarray(0, 16);
  expect(b.readUInt32BE(16)).toBe(4096);
  expect(b[20]).toBe(65);
  const asPublic = b.subarray(21, 86);
  const shared = device.curve.computeSecret(asPublic);
  const ikm = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      device.auth,
      Buffer.concat([
        Buffer.from("WebPush: info\0"),
        device.curve.getPublicKey(),
        asPublic,
      ]),
      32,
    ),
  );
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0"),
      16,
    ),
  );
  const nonce = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
  );
  const cipher = createDecipheriv("aes-128-gcm", key, nonce);
  cipher.setAuthTag(b.subarray(-16));
  const decoded = Buffer.concat([
    cipher.update(b.subarray(86, -16)),
    cipher.final(),
  ]);
  expect(decoded.at(-1)).toBe(2);
  return JSON.parse(decoded.subarray(0, -1).toString("utf8"));
}

it("encrypts only generic decision routing for the subscribed device and signs an Apple VAPID ticket", async () => {
  const h = harness(),
    device = makeDevice(),
    ev = h.event();
  expect(
    (await h.api("/subscription", "PUT", device.subscription)).status,
  ).toBe(204);
  expect((await h.api("/notify", "POST", ev)).status).toBe(202);
  expect(h.sent).toHaveLength(1);
  const post = h.sent[0];
  expect(post.url).toBe("https://web.push.apple.com/simulated");
  expect(post.redirect).toBe("manual");
  expect(post.method).toBe("POST");
  expect([
    post.headers.get("TTL"),
    post.headers.get("Urgency"),
    post.headers.get("Content-Encoding"),
  ]).toEqual(["0", "high", "aes128gcm"]);
  expect(await readPush(post, device)).toEqual({
    type: "owner-clarification",
    requestId: ev.requestId,
    deadline: ev.expiresAt,
  });
  expect(h.liveEvents).toEqual([
    "/pending/" + ev.requestId + "/" + ev.decisionId,
  ]);
  const auth = post.headers.get("Authorization")!;
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(auth)!;
  expect(m[4]).toBe(h.env.OWNER_PUSH_VAPID_PUBLIC_KEY);
  expect(JSON.parse(Buffer.from(m[1], "base64url").toString())).toMatchObject({
    alg: "ES256",
  });
  const claims = JSON.parse(Buffer.from(m[2], "base64url").toString());
  expect(claims).toEqual({
    aud: "https://web.push.apple.com",
    exp: Math.floor(h.now() / 1000) + 43200,
    sub: h.env.OWNER_PUSH_VAPID_SUBJECT,
  });
  const point = h.signer.getPublicKey(),
    key = createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: b64(point.subarray(1, 33)),
        y: b64(point.subarray(33)),
      },
    });
  expect(
    verify(
      "sha256",
      Buffer.from(m[1] + "." + m[2]),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(m[3], "base64url"),
    ),
  ).toBe(true);
  const stored = JSON.stringify([...h.store.entries.values()]);
  for (const v of [
    device.subscription.endpoint,
    device.subscription.keys.p256dh,
    device.subscription.keys.auth,
    ev.requestId,
    ev.decisionId,
    auth,
  ])
    expect(stored).not.toContain(v);
});

it.each([
  "https://other.example.test/device",
  "https://web.push.apple.com:8443/device",
  "https://web.push.apple.com/push?token=x",
  "https://web.push.apple.com/%2fdevice",
  "https://web.push.apple.com/../device",
  "https://web.push.apple.com@domain.test/a",
])(
  "restricts enrollment to the one canonical Apple endpoint format",
  async (endpoint) => {
    const h = harness();
    expect(
      (
        await h.api("/subscription", "PUT", {
          ...makeDevice().subscription,
          endpoint,
        })
      ).status,
    ).toBe(400);
    expect(h.store.entries.size).toBe(0);
    expect(h.sent).toHaveLength(0);
  },
);
it("verifies browser keys and refuses expired subscriptions", async () => {
  const h = harness(),
    d = makeDevice().subscription;
  for (const input of [
    { ...d, expirationTime: h.now() - 1 },
    { ...d, keys: { ...d.keys, p256dh: b64(Buffer.alloc(65, 4)) } },
    { ...d, keys: { ...d.keys, auth: "short" } },
  ])
    expect((await h.api("/subscription", "PUT", input)).status).toBe(400);
  expect(h.store.entries.size).toBe(0);
});
it.each([404, 410])(
  "removes only the subscription refused by the provider with %d",
  async (status) => {
    const h = harness(),
      d = makeDevice().subscription;
    await h.api("/subscription", "PUT", d);
    h.mock.mockResolvedValueOnce(new Response(null, { status }));
    expect((await h.api("/notify", "POST", h.event())).status).toBe(503);
    expect(await (await h.api("/subscription", "GET")).json()).toEqual({
      subscribed: false,
    });
  },
);
it("revokes only the endpoint selected by the owner or rejected by the provider", async () => {
  const h = harness(),
    d = makeDevice().subscription,
    other = makeDevice().subscription;
  await h.api("/subscription", "PUT", d);
  await h.api("/subscription", "PUT", other);
  h.mock.mockImplementationOnce(async () => {
    return new Response(null, { status: 410 });
  });
  expect((await h.api("/notify", "POST", h.event())).status).toBe(202);
  expect(h.mock).toHaveBeenCalledTimes(2);
  await h.api("/subscription", "DELETE", { endpoint: d.endpoint });
  for (const [endpoint, subscribed] of [
    [d.endpoint, false],
    [other.endpoint, true],
  ]) {
    expect(
      await (await h.api("/subscription/status", "POST", { endpoint })).json(),
    ).toEqual({ subscribed });
  }
  await h.api("/subscription", "DELETE", { endpoint: other.endpoint });
  expect(await (await h.api("/subscription", "GET")).json()).toEqual({
    subscribed: false,
  });
});
it("keeps a refreshed subscription when a provider refusal for its previous revision arrives", async () => {
  const h = harness(),
    first = makeDevice(),
    refreshed = makeDevice();
  refreshed.subscription.endpoint = first.subscription.endpoint;
  await h.api("/subscription", "PUT", first.subscription);
  h.mock.mockImplementationOnce(async () => {
    expect(
      (await h.api("/subscription", "PUT", refreshed.subscription)).status,
    ).toBe(204);
    return new Response(null, { status: 410 });
  });
  expect((await h.api("/notify", "POST", h.event())).status).toBe(503);
  expect((await h.api("/notify", "POST", h.event())).status).toBe(202);
  expect(h.sent).toHaveLength(1);
  expect((await readPush(h.sent[0], refreshed)).type).toBe(
    "owner-clarification",
  );
});
it("preserves a legacy sealed row when enrolling a new device and encrypts one packet for each", async () => {
  const h = harness(),
    first = makeDevice(),
    second = makeDevice(),
    ev = h.event();
  expect((await h.api("/subscription", "PUT", first.subscription)).status).toBe(
    204,
  );
  // The original registry stored exactly this envelope, without an array.
  const [legacy] = await h.store.get("device");
  await h.store.put("device", legacy);
  h.restart();
  expect(
    (await h.api("/subscription", "PUT", second.subscription)).status,
  ).toBe(204);
  const statuses = await Promise.all(
    [ev, ev, ev].map(async (e) => (await h.api("/notify", "POST", e)).status),
  );
  expect(statuses.sort()).toEqual([202, 204, 204]);
  expect(h.sent).toHaveLength(2);
  const content = {
    type: "owner-clarification",
    requestId: ev.requestId,
    deadline: ev.expiresAt,
  };
  expect(await readPush(h.sent[0], first)).toEqual(content);
  expect(await readPush(h.sent[1], second)).toEqual(content);
  expect(h.check).toHaveBeenCalledTimes(2);
  h.restart();
  expect((await h.api("/notify", "POST", ev)).status).toBe(204);
  expect(h.sent).toHaveLength(2);
});

it("lists legacy and labelled devices without exposing provider data, and removes only the selected device", async () => {
  const h = harness(),
    first = makeDevice(),
    renewed = makeDevice(),
    second = makeDevice(),
    path = "/subscription/devices";
  await h.api("/subscription", "PUT", first.subscription);
  const [stored] = await h.store.get("device");
  const { revision, iv, ciphertext } = stored;
  await h.store.put("device", { revision, iv, ciphertext });
  h.restart();
  await h.api("/subscription", "PUT", second.subscription, {
    "X-Owner-Device-Kind": "iphone",
  });
  const listed = await h.api(path, "GET");
  const content = await listed.text();
  const { devices, limit } = JSON.parse(content);
  expect(limit).toBe(5);
  expect(devices).toEqual([
    { id: revision, kind: null, enrolledAt: null },
    { id: expect.any(String), kind: "iphone", enrolledAt: h.now() },
  ]);
  for (const device of [first, second]) {
    expect(content).not.toContain(device.subscription.endpoint);
    expect(content).not.toContain(device.subscription.keys.auth);
    expect(content).not.toContain(device.subscription.keys.p256dh);
  }
  expect(
    (await h.api(path, "DELETE", { endpoint: first.subscription.endpoint }))
      .status,
  ).toBe(400);
  renewed.subscription.endpoint = first.subscription.endpoint;
  await h.api("/subscription", "PUT", renewed.subscription);
  expect((await h.api(path, "DELETE", { deviceId: revision })).status).toBe(
    204,
  );
  expect((await h.api(path, "DELETE", { deviceId: revision })).status).toBe(
    204,
  );
  expect((await (await h.api(path, "GET")).json()).devices).toEqual([
    devices[1],
  ]);
  expect((await h.api("/notify", "POST", h.event())).status).toBe(202);
  expect(h.sent).toHaveLength(1);
  expect((await readPush(h.sent[0], second)).type).toBe("owner-clarification");
});

it("requires an authenticated same-origin management form and preserves other enrolments", async () => {
  const h = harness(),
    first = makeDevice(),
    second = makeDevice();
  await h.api("/subscription", "PUT", first.subscription, {
    "X-Owner-Device-Kind": "iphone",
  });
  await h.api("/subscription", "PUT", second.subscription, {
    "X-Owner-Device-Kind": "ipad",
  });
  const origin = "https://stage.example.test";
  const url = origin + "/owner/dispositivi";
  const secret = crypto.randomUUID();
  const env = {
    ...h.env,
    OWNER_PANEL_ORIGIN: origin,
    OWNER_PANEL_SECRET: secret,
    OWNER_PUSH_REGISTRY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (href: string, init?: RequestInit) =>
          h.fetch(new Request(href, init)),
      }),
    },
  };
  const auth = { Authorization: "Basic " + btoa("owner:" + secret) };
  expect((await routeStageDevices(new Request(url), env))?.status).toBe(401);
  const get = (href = url) =>
    routeStageDevices(new Request(href, { headers: auth }), env);
  const body = await (await get())?.text();
  expect(body).toContain("iPhone");
  expect(body).toContain("iPad");
  expect(body).not.toContain(first.subscription.endpoint);
  expect(body).not.toContain(second.subscription.keys.auth);
  const id = body!.match(/name="deviceId" value="([^"]+)"/)![1];
  const remove = (
    from = origin,
    input = new URLSearchParams({ deviceId: id }),
  ) =>
    routeStageDevices(
      new Request(url, {
        method: "POST",
        headers: { ...auth, Origin: from },
        body: input,
      }),
      env,
    );
  expect((await remove("https://other.example.test"))?.status).toBe(403);
  expect(
    (
      await remove(
        origin,
        new URLSearchParams([
          ["deviceId", id],
          ["deviceId", id],
        ]),
      )
    )?.status,
  ).toBe(400);
  expect(await (await get())?.text()).toContain("iPhone");
  const removed = await remove();
  expect(removed?.status).toBe(303);
  const result = await (
    await get(origin + removed!.headers.get("Location"))
  )?.text();
  expect(result).toContain("Dispositivo rimosso");
  expect(result).toContain("iPad");
  expect(result).not.toContain("iPhone");
});
it("enforces the five-device limit even under concurrent enrollment", async () => {
  const h = harness(),
    devices = Array.from({ length: 6 }, () => makeDevice().subscription);
  const statuses = await Promise.all(
    devices.map(async (d) => (await h.api("/subscription", "PUT", d)).status),
  );
  expect(statuses.filter((c) => c === 204)).toHaveLength(5);
  expect(statuses.filter((c) => c === 409)).toHaveLength(1);
  const accepted = devices[statuses.indexOf(204)];
  const denied = devices[statuses.indexOf(409)];
  expect((await h.api("/subscription", "PUT", accepted)).status).toBe(204);
  expect(
    (await h.api("/subscription", "DELETE", { endpoint: accepted.endpoint }))
      .status,
  ).toBe(204);
  expect((await h.api("/subscription", "PUT", denied)).status).toBe(204);
});
it("does not count expired subscriptions towards the limit or deliver to them", async () => {
  const h = harness(),
    expired = makeDevice().subscription;
  await h.api("/subscription", "PUT", {
    ...expired,
    expirationTime: h.now() + 1,
  });
  for (let i = 0; i < 4; i++) {
    expect(
      (await h.api("/subscription", "PUT", makeDevice().subscription)).status,
    ).toBe(204);
  }
  h.advance(1);
  expect(
    (await h.api("/subscription", "PUT", makeDevice().subscription)).status,
  ).toBe(204);
  expect(
    await (
      await h.api("/subscription/status", "POST", {
        endpoint: expired.endpoint,
      })
    ).json(),
  ).toEqual({ subscribed: false });
  expect((await h.api("/notify", "POST", h.event())).status).toBe(202);
  expect(h.sent).toHaveLength(5);
});
it("checks the live call again before sending to a second device", async () => {
  const h = harness(),
    first = makeDevice(),
    second = makeDevice(),
    ev = h.event();
  await h.api("/subscription", "PUT", first.subscription);
  await h.api("/subscription", "PUT", second.subscription);
  h.check
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 410 }));
  expect((await h.api("/notify", "POST", ev)).status).toBe(202);
  expect(h.check).toHaveBeenCalledTimes(2);
  expect(h.sent).toHaveLength(1);
  expect((await readPush(h.sent[0], first)).requestId).toBe(ev.requestId);
});
it("consumes duplicate events concurrently and across a new instance even after a transport failure", async () => {
  const h = harness(),
    ev = h.event();
  await h.api("/subscription", "PUT", makeDevice().subscription);
  h.mock.mockRejectedValueOnce(Error("synthetic timeout"));
  const codes = await Promise.all(
    Array.from(
      { length: 7 },
      async () => (await h.api("/notify", "POST", ev)).status,
    ),
  );
  expect(codes.filter((c) => c === 503)).toHaveLength(1);
  expect(h.mock).toHaveBeenCalledTimes(1);
  h.restart();
  expect((await h.api("/notify", "POST", ev)).status).toBe(204);
  expect(h.mock).toHaveBeenCalledTimes(1);
});
it.each([
  "expired",
  "closed",
  "expires while checking",
  "device revoked while checking",
])("never dispatches for %s", async (mode) => {
  const h = harness(),
    d = makeDevice().subscription,
    ev = h.event();
  await h.api("/subscription", "PUT", d);
  if (mode === "expired") h.advance(30000);
  h.check.mockImplementationOnce(async () => {
    if (mode === "expires while checking") h.advance(30000);
    if (mode === "device revoked while checking")
      await h.api("/subscription", "DELETE", { endpoint: d.endpoint });
    return new Response(null, { status: mode === "closed" ? 410 : 204 });
  });
  expect((await h.api("/notify", "POST", ev)).status).toBe(204);
  expect(h.mock).not.toHaveBeenCalled();
});
it("a missing mode-specific binding never falls back to another transport", async () => {
  const h = harness();
  h.env.OWNER_PUSH_TRANSPORT = "apple-device-pilot";
  await h.api("/subscription", "PUT", makeDevice().subscription);
  expect((await h.api("/notify", "POST", h.event())).status).toBe(503);
  expect(h.mock).not.toHaveBeenCalled();
  const pilot = vi.fn();
  h.env.OWNER_PUSH_APPLE_PILOT = { fetch: pilot };
  h.env.OWNER_PUSH_TRANSPORT = "simulated";
  delete h.env.OWNER_PUSH_SINK;
  expect((await h.api("/notify", "POST", h.event())).status).toBe(503);
  expect(pilot).not.toHaveBeenCalled();
});
it("the explicitly bound future pilot permits at most one dispatch across restarts", async () => {
  const h = harness();
  const d = makeDevice().subscription;
  await h.api("/subscription", "PUT", d);
  const pilot = vi.fn(async (req: Request) => {
    expect(req.url).toBe(d.endpoint);
    return new Response(null, { status: 201 });
  });
  h.env.OWNER_PUSH_TRANSPORT = "apple-device-pilot";
  h.env.OWNER_PUSH_APPLE_PILOT = { fetch: pilot };
  const codes = await Promise.all(
    [h.event(), h.event()].map(
      async (ev) => (await h.api("/notify", "POST", ev)).status,
    ),
  );
  expect(codes.sort()).toEqual([202, 204]);
  h.restart();
  expect((await h.api("/notify", "POST", h.event())).status).toBe(204);
  expect(pilot).toHaveBeenCalledTimes(1);
  expect(h.mock).not.toHaveBeenCalled();
});
it("the one-shot physical pilot refuses to choose among multiple enrolled devices", async () => {
  const h = harness(),
    first = makeDevice(),
    second = makeDevice();
  await h.api("/subscription", "PUT", first.subscription);
  await h.api("/subscription", "PUT", second.subscription);
  h.env.OWNER_PUSH_TRANSPORT = "apple-device-pilot";
  const pilot = vi.fn(async (request: Request) => {
    expect(request.url).toBe(second.subscription.endpoint);
    return new Response(null, { status: 201 });
  });
  h.env.OWNER_PUSH_APPLE_PILOT = { fetch: pilot };
  expect((await h.api("/notify", "POST", h.event())).status).toBe(409);
  expect(pilot).not.toHaveBeenCalled();
  await h.api("/subscription", "DELETE", {
    endpoint: first.subscription.endpoint,
  });
  expect((await h.api("/notify", "POST", h.event())).status).toBe(202);
  expect(pilot).toHaveBeenCalledTimes(1);
});

it("a definitively cancelled decision preserves the single future pilot attempt", async () => {
  const h = harness();
  await h.api("/subscription", "PUT", makeDevice().subscription);
  h.env.OWNER_PUSH_TRANSPORT = "apple-device-pilot";
  const pilot = vi.fn(async () => new Response(null, { status: 201 }));
  h.env.OWNER_PUSH_APPLE_PILOT = { fetch: pilot };
  h.check.mockResolvedValueOnce(new Response(null, { status: 410 }));
  expect((await h.api("/notify", "POST", h.event())).status).toBe(204);
  expect(pilot).not.toHaveBeenCalled();
  expect((await h.api("/notify", "POST", h.event())).status).toBe(202);
  expect(pilot).toHaveBeenCalledTimes(1);
});
it("an ambiguous pilot dispatch remains consumed across replacement and restart", async () => {
  const h = harness(),
    old = makeDevice().subscription;
  await h.api("/subscription", "PUT", old);
  h.env.OWNER_PUSH_TRANSPORT = "apple-device-pilot";
  const pilot = vi.fn(async () => {
    throw Error("mock transport failure");
  });
  h.env.OWNER_PUSH_APPLE_PILOT = { fetch: pilot };
  expect((await h.api("/notify", "POST", h.event())).status).toBe(503);
  h.restart();
  await h.api("/subscription", "DELETE", { endpoint: old.endpoint });
  await h.api("/subscription", "PUT", makeDevice().subscription);
  expect((await h.api("/notify", "POST", h.event())).status).toBe(204);
  expect(pilot).toHaveBeenCalledTimes(1);
});

it("blocks redirects from both the authoritative lookup and the push transport without a second attempt", async () => {
  const h = harness();
  await h.api("/subscription", "PUT", makeDevice().subscription);
  const location = "https://different.example.test/";
  h.check.mockImplementationOnce(async (_url, options) => {
    expect(options.redirect).toBe("manual");
    return Response.redirect(location, 307);
  });
  const first = h.event();
  expect((await h.api("/notify", "POST", first)).status).toBe(204);
  expect(h.mock).not.toHaveBeenCalled();
  h.mock.mockImplementationOnce(async (request) => {
    expect(request.redirect).toBe("manual");
    return Response.redirect(location, 308);
  });
  const second = h.event();
  expect((await h.api("/notify", "POST", second)).status).toBe(503);
  expect((await h.api("/notify", "POST", second)).status).toBe(204);
  expect(h.mock).toHaveBeenCalledTimes(1);
  expect(h.check).toHaveBeenCalledTimes(2);
});

describe("production manual test notification", () => {
  afterEach(() => vi.unstubAllGlobals());

  function production() {
    const h = harness();
    const send = vi.fn(
      async (_packet: Request, _init: RequestInit) =>
        new Response(null, { status: 201 }),
    );
    vi.stubGlobal("fetch", send);
    h.env.OWNER_PORTAL_MODE = "production";
    h.env.OWNER_PUSH_TEST_ENABLED = "true";
    h.env.OWNER_PANEL_ORIGIN = "https://owner.example.test";
    return { ...h, send };
  }

  it("delivers a generic encrypted message only to the selected enrolled device", async () => {
    const h = production();
    const device = makeDevice();
    const other = makeDevice();
    for (const { subscription } of [device, other])
      expect((await h.api("/subscription", "PUT", subscription)).status).toBe(
        204,
      );
    const { endpoint } = device.subscription;
    expect(
      (await h.api("/subscription/status", "POST", { endpoint })).status,
    ).toBe(200);
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(202);
    expect(h.send).toHaveBeenCalledTimes(1);
    const [packet, options] = h.send.mock.calls[0];
    expect(packet.url).toBe(endpoint);
    expect(packet.redirect).toBe("manual");
    expect(options.redirect).toBe("manual");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(packet.headers.get("TTL")).toBe("0");
    expect(await readPush(packet, device)).toEqual({ type: "owner-test" });
    const authorization = packet.headers.get("Authorization")!;
    const jwtPayload = authorization.match(/^vapid t=[^.]+\.([^.]+)/)![1];
    expect(
      JSON.parse(Buffer.from(jwtPayload, "base64url").toString()),
    ).toMatchObject({
      aud: "https://web.push.apple.com",
      sub: "https://owner.example.test/owner/",
    });
    expect(JSON.stringify([...h.store.entries])).not.toContain(endpoint);
    expect(JSON.stringify([...h.store.entries])).not.toContain(authorization);
    h.restart();
    h.advance(30000);
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(202);
    expect(h.send.mock.calls[1][0].headers.get("Authorization")).toBe(
      authorization,
    );
    expect(h.check).not.toHaveBeenCalled();
    expect(h.mock).not.toHaveBeenCalled();
  });

  it("requires the production flag, an enrolled Apple endpoint and the exact test request", async () => {
    const h = production();
    const { subscription } = makeDevice();
    const { endpoint } = subscription;
    h.env.OWNER_PUSH_TEST_ENABLED = "false";
    expect((await h.api("/subscription", "PUT", subscription)).status).toBe(
      404,
    );
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(404);
    h.env.OWNER_PUSH_TEST_ENABLED = "true";
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(404);
    expect(
      (
        await h.api("/subscription/test", "POST", {
          endpoint: "https://web.push.apple.com.example.test/token",
        })
      ).status,
    ).toBe(400);
    await h.api("/subscription", "PUT", subscription);
    expect(
      (
        await h.api("/subscription/test", "POST", {
          endpoint,
          title: "override",
        })
      ).status,
    ).toBe(400);
    expect((await h.api("/subscription/test", "GET")).status).toBe(405);
    expect((await h.api("/notify", "POST", h.event())).status).toBe(404);
    expect((await h.api("/subscription", "DELETE", { endpoint })).status).toBe(
      204,
    );
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(404);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("limits concurrent attempts, restarts and repeated tests across devices", async () => {
    const h = production();
    const { subscription } = makeDevice();
    const second = makeDevice().subscription;
    await h.api("/subscription", "PUT", subscription);
    await h.api("/subscription", "PUT", second);
    const outcomes = await Promise.all(
      [subscription, second].map(({ endpoint }) =>
        h.api("/subscription/test", "POST", { endpoint }),
      ),
    );
    expect(outcomes.map((response) => response.status).sort()).toEqual([
      202, 429,
    ]);
    h.restart();
    expect(
      (await h.api("/subscription/test", "POST", { endpoint: second.endpoint }))
        .status,
    ).toBe(429);
    for (let i = 0; i < 7; i++) {
      h.advance(30000);
      expect(
        (
          await h.api("/subscription/test", "POST", {
            endpoint: second.endpoint,
          })
        ).status,
      ).toBe(202);
    }
    h.advance(30000);
    expect(
      (await h.api("/subscription/test", "POST", { endpoint: second.endpoint }))
        .status,
    ).toBe(429);
    expect(h.send).toHaveBeenCalledTimes(8);
    h.advance(60 * 60000);
    expect(
      (await h.api("/subscription/test", "POST", { endpoint: second.endpoint }))
        .status,
    ).toBe(202);
  });

  it("treats redirects and uncertain failures as one rejected attempt", async () => {
    const h = production();
    const { subscription } = makeDevice();
    await h.api("/subscription", "PUT", subscription);
    const { endpoint } = subscription;
    h.send.mockResolvedValueOnce(
      Response.redirect("https://untrusted.test/", 307),
    );
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(503);
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(429);
    expect(h.send).toHaveBeenCalledTimes(1);
    h.advance(30000);
    h.send.mockRejectedValueOnce(new Error("transport fixture"));
    expect(
      (await h.api("/subscription/test", "POST", { endpoint })).status,
    ).toBe(503);
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it("removes only the selected subscription if the provider reports expiry", async () => {
    const h = production();
    const { subscription } = makeDevice();
    const other = makeDevice().subscription;
    await h.api("/subscription", "PUT", subscription);
    await h.api("/subscription", "PUT", other);
    h.send.mockResolvedValueOnce(new Response(null, { status: 410 }));
    expect(
      (
        await h.api("/subscription/test", "POST", {
          endpoint: subscription.endpoint,
        })
      ).status,
    ).toBe(410);
    expect(
      await (
        await h.api("/subscription/status", "POST", {
          endpoint: subscription.endpoint,
        })
      ).json(),
    ).toEqual({ subscribed: false });
    expect(
      await (
        await h.api("/subscription/status", "POST", {
          endpoint: other.endpoint,
        })
      ).json(),
    ).toEqual({ subscribed: true });
    expect(h.send).toHaveBeenCalledTimes(1);
  });
});
