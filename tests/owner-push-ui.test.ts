import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const { ownerPushAsset } = await import(
  new URL("../workers/voice/src/owner-push-ui.mjs", import.meta.url).href
);
const origin = "https://owner-lab.example.test";
const active = {
  type: "owner-clarification",
  requestId: "12345678-1234-4000-8000-123456789012",
  deadline: 2000,
};
async function virtualWorker() {
  const listeners = new Map<string, (event: any) => void>();
  const notices: { title: string; options: any }[] = [];
  const opened: string[] = [];
  let time = 1000,
    closed = 0;
  runInNewContext(await ownerPushAsset("/owner/sw.js").text(), {
    self: {
      location: { origin },
      addEventListener: (event: string, handler: (e: any) => void) =>
        listeners.set(event, handler),
      registration: {
        showNotification: async (title: string, options: any) => {
          notices.push({ title, options });
        },
      },
      clients: {
        openWindow: async (url: string) => {
          opened.push(url);
        },
      },
    },
    URL,
    Date: { now: () => time },
    fetch: () => {
      throw Error("worker must not fetch status or act during push");
    },
  });
  async function emit(name: string, payload: any) {
    let result: unknown;
    listeners.get(name)!({
      ...payload,
      waitUntil: (p: unknown) => {
        result = p;
      },
    });
    await result;
  }
  return {
    notices,
    opened,
    closed: () => closed,
    at: (ms: number) => {
      time = ms;
    },
    push: (data: unknown) => emit("push", { data: { json: () => data } }),
    click: (data: unknown) =>
      emit("notificationclick", {
        notification: { data, close: () => closed++ },
      }),
  };
}
it("immediately displays generic copy only and carries minimal local routing data", async () => {
  const sw = await virtualWorker();
  await sw.push({
    ...active,
    instructions: "private instructions",
    nonce: "private nonce",
    url: "https://unrelated.example.test/",
  });
  expect(sw.notices).toHaveLength(1);
  const { title, options } = sw.notices[0];
  expect([title, options.body]).toEqual([
    "Pannello privato",
    "Apri il pannello per verificare lo stato.",
  ]);
  expect(options.data).toEqual(active);
  expect(options).not.toHaveProperty("actions");
  expect(sw.opened).toHaveLength(0);
  await sw.click(options.data);
  expect(sw.closed()).toBe(1);
  expect(sw.opened).toEqual([origin + "/owner/calls/" + active.requestId]);
});
it.each([
  { ...active, deadline: -1 },
  { ...active, type: "approval" },
  { ...active, requestId: "//unrelated.example.test" },
  { ...active, deadline: "9999999999999" },
  null,
])(
  "handles invalid messages without leaking details or opening a supplied URL",
  async (payload) => {
    const sw = await virtualWorker();
    await sw.push(payload);
    expect(sw.notices[0].options.data).toBeNull();
    await sw.click(payload);
    expect(sw.opened).toEqual([origin + "/owner/"]);
  },
);
it("uses the authenticated call page to resolve expiry when a delayed notification is tapped", async () => {
  const sw = await virtualWorker();
  await sw.push(active);
  sw.at(active.deadline);
  await sw.click(sw.notices[0].options.data);
  expect(sw.opened).toEqual([origin + "/owner/calls/" + active.requestId]);
});
it("shows a generic test notification and opens the fixed owner settings page", async () => {
  const sw = await virtualWorker();
  await sw.push({
    type: "owner-test",
    message: "private content",
    requestId: active.requestId,
    url: "https://unrelated.example.test/",
  });
  expect(sw.notices).toEqual([
    {
      title: "Assistente telefonico",
      options: {
        body: "Notifica di prova.",
        icon: "/owner/icon-192.png",
        data: { type: "owner-test" },
      },
    },
  ]);
  expect(sw.opened).toEqual([]);
  await sw.click({
    ...sw.notices[0].options.data,
    url: "https://unrelated.example.test/",
  });
  expect(sw.closed()).toBe(1);
  expect(sw.opened).toEqual([origin + "/owner/notifiche"]);
});
it("offers production notification controls only through the explicit settings asset", async () => {
  expect(ownerPushAsset("/owner/notifiche")).toBeNull();
  const page = ownerPushAsset("/owner/notifiche", {
    notificationSettings: true,
  });
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  const body = await page.text();
  expect(body).toContain("<h1>Notifiche</h1>");
  expect(body).toContain('href="/owner/"');
  expect(body).toContain('id="test-notification" hidden');
  expect(body).not.toContain("Prova una domanda simulata");
});
it("serves a standalone owner-scoped app, correctly sized PNGs, and no offline caching of call decisions", async () => {
  const manifest = await ownerPushAsset("/owner/manifest.webmanifest").json();
  expect(manifest).toMatchObject({
    id: "/owner/",
    display: "standalone",
    scope: "/owner/",
    start_url: "/owner/",
  });
  for (const size of [180, 192, 512]) {
    const response = ownerPushAsset("/owner/icon-" + size + ".png");
    expect(response.headers.get("content-type")).toBe("image/png");
    const buf = Buffer.from(await response.arrayBuffer());
    expect(buf.toString("ascii", 1, 4)).toBe("PNG");
    expect([buf.readUInt32BE(16), buf.readUInt32BE(20)]).toEqual([size, size]);
  }
  const home = ownerPushAsset("/owner/");
  expect(home.headers.get("cache-control")).toBe("no-store");
  expect(await home.text()).toContain('rel="apple-touch-icon"');
  const worker = ownerPushAsset("/owner/sw.js");
  expect(worker.headers.get("service-worker-allowed")).toBe("/owner/");
  expect(await worker.text()).not.toMatch(
    /addEventListener\("fetch"|caches\.open/,
  );
  expect(ownerPushAsset("/owner/calls/" + active.requestId)).toBeNull();
});
