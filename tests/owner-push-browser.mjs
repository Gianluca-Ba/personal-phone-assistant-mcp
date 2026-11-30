// Real browser and service-worker lifecycle on a loopback origin. Permission,
// push subscription, notification display and window opening are simulated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createECDH, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { ownerPushAsset } from "../workers/voice/src/owner-push-ui.mjs";

const { chromium, webkit, devices } = createRequire(import.meta.url)(
  process.env.OWNER_PLAYWRIGHT || process.env.OAUTH_PLAYWRIGHT || "playwright",
);
const endpoint = "https://web.push.apple.com/local-synthetic-only";
const key = createECDH("prime256v1").generateKeys().toString("base64url");
const demoPath = "/owner/calls/" + randomUUID();
const password = randomUUID();
let subscribed = false;
const calls = [];
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://fixture.invalid").pathname;
    const staticAsset = ownerPushAsset(pathname);
    if (
      (pathname === "/owner/" || !staticAsset) &&
      req.headers.authorization !==
        "Basic " + Buffer.from("owner:" + password).toString("base64")
    ) {
      res
        .writeHead(401, {
          "WWW-Authenticate": 'Basic realm="Local synthetic owner"',
        })
        .end();
      return;
    }
    if (staticAsset) {
      res.writeHead(
        staticAsset.status,
        Object.fromEntries(staticAsset.headers),
      );
      res.end(Buffer.from(await staticAsset.arrayBuffer()));
      return;
    }
    let data = null;
    if (req.method === "POST") {
      assert.equal(req.headers.origin, origin);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      data = JSON.parse(Buffer.concat(chunks).toString());
    }
    calls.push([req.method, pathname]);
    let body;
    switch (pathname) {
      case "/owner/push/config":
        body = { publicKey: key, simulated: true, demoUrl: "/owner/push/demo" };
        break;
      case "/owner/push/subscribe":
        assert.equal(data.subscription.endpoint, endpoint);
        subscribed = true;
        body = { subscribed };
        break;
      case "/owner/push/status":
        assert.equal(data.endpoint, endpoint);
        body = { subscribed };
        break;
      case "/owner/push/unsubscribe":
        assert.equal(data.endpoint, endpoint);
        subscribed = false;
        body = { subscribed };
        break;
      case "/owner/push/demo":
        assert.deepEqual(data, {});
        body = { panelUrl: demoPath };
        break;
      default:
        res
          .writeHead(pathname === demoPath ? 200 : 404, {
            "Content-Type": "text/plain",
          })
          .end("Pannello simulato");
        return;
    }
    res
      .writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      })
      .end(JSON.stringify(body));
  } catch {
    res.writeHead(500).end("Fixture error");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const screenshotDirectory = path.resolve(".wrangler/owner-push-preview");
await mkdir(screenshotDirectory, { recursive: true });
async function desktop() {
  const browser = await chromium.launch({
    executablePath: process.env.OWNER_CHROMIUM || process.env.OAUTH_CHROMIUM,
    args: ["--disable-background-networking"],
  });
  try {
    const context = await browser.newContext({
      httpCredentials: { username: "owner", password, origin },
      viewport: { width: 1000, height: 820 },
    });
    await context.addInitScript(
      ({ endpoint }) => {
        window.pushFixture = { count: 0, gesture: false, revoked: 0 };
        const fakeSubscription = {
          endpoint,
          toJSON: () => ({ endpoint, keys: {} }),
          unsubscribe: async () => {
            sessionStorage.removeItem("simulated-subscription");
            window.pushFixture.revoked++;
            return true;
          },
        };
        Object.defineProperty(
          ServiceWorkerRegistration.prototype,
          "pushManager",
          {
            configurable: true,
            get: () => ({
              getSubscription: async () =>
                sessionStorage.getItem("simulated-subscription")
                  ? fakeSubscription
                  : null,
              subscribe: async (options) => {
                window.pushFixture.count++;
                window.pushFixture.gesture = navigator.userActivation.isActive;
                if (
                  !options.userVisibleOnly ||
                  options.applicationServerKey.length !== 65 ||
                  !window.pushFixture.gesture
                )
                  throw Error("Invalid simulated subscription");
                sessionStorage.setItem("simulated-subscription", "1");
                return fakeSubscription;
              },
            }),
          },
        );
      },
      { endpoint },
    );
    context.setDefaultTimeout(6000);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(origin + "/owner/");
    const enable = page.getByRole("button", {
      name: "Attiva su questo dispositivo",
      exact: true,
    });
    await enable.waitFor();
    assert.equal(await page.evaluate(() => window.pushFixture.count), 0);
    assert.equal(
      calls.some(([, p]) => p === "/owner/push/subscribe"),
      false,
    );
    await enable.focus();
    await page.keyboard.press("Enter");
    const disable = page.getByRole("button", {
      name: "Disattiva su questo dispositivo",
      exact: true,
    });
    await disable.waitFor();
    assert.equal(await page.evaluate(() => window.pushFixture.gesture), true);
    assert.equal(subscribed, true);
    await page.screenshot({
      path: path.join(screenshotDirectory, "desktop.png"),
    });
    await disable.click();
    await enable.waitFor();
    assert.equal(subscribed, false);
    assert.equal(await page.evaluate(() => window.pushFixture.revoked), 1);
    // Subscribe again, then simulate server-side replacement by another phone.
    await enable.click();
    await disable.waitFor();
    subscribed = false;
    await page.reload();
    await enable.waitFor();
    assert.ok(
      calls.some(
        ([method, p]) => method === "POST" && p === "/owner/push/status",
      ),
    );
    const sw = context.serviceWorkers()[0];
    assert.ok(sw);
    const workerResult = await sw.evaluate(async (id) => {
      const shown = [],
        opened = [];
      Object.defineProperty(self.registration, "showNotification", {
        configurable: true,
        value: async (title, options) => shown.push({ title, options }),
      });
      Object.defineProperty(self.clients, "openWindow", {
        configurable: true,
        value: async (url) => opened.push(url),
      });
      async function dispatch(name, values) {
        const event = new Event(name);
        let work;
        Object.assign(event, values, {
          waitUntil(promise) {
            work = promise;
          },
        });
        self.dispatchEvent(event);
        await work;
      }
      await dispatch("push", {
        data: {
          json: () => ({
            type: "owner-clarification",
            requestId: id,
            deadline: Date.now() + 30000,
            nonce: "private test",
            url: "https://unrelated.example.test/",
          }),
        },
      });
      await dispatch("notificationclick", {
        notification: { data: shown[0].options.data, close() {} },
      });
      await dispatch("notificationclick", {
        notification: {
          data: { ...shown[0].options.data, deadline: Date.now() - 1 },
          close() {},
        },
      });
      return { shown, opened };
    }, demoPath.split("/").at(-1));
    assert.equal(workerResult.shown.length, 1);
    assert.equal(workerResult.shown[0].title, "Pannello privato");
    assert.equal(
      workerResult.shown[0].options.body,
      "Apri il pannello per verificare lo stato.",
    );
    assert.deepEqual(workerResult.opened, [
      origin + demoPath,
      origin + demoPath,
    ]);
    assert.equal(
      calls.some(([, p]) => p === "/owner/push/demo"),
      false,
    );
    const demo = page.getByRole("button", {
      name: "Prova una domanda simulata",
    });
    await demo.click();
    await page.waitForURL(origin + demoPath);
    assert.equal(
      calls.filter(([m, p]) => m === "POST" && p === "/owner/push/demo").length,
      1,
    );
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
async function iphone() {
  const browser = await webkit.launch({
    executablePath: process.env.OWNER_WEBKIT || process.env.OAUTH_WEBKIT,
  });
  try {
    const context = await browser.newContext({
      ...devices["iPhone 13"],
      httpCredentials: { username: "owner", password, origin },
    });
    // Seed the authenticated first request in WebKit's device emulator. The
    // fixture verifies the 401 challenge independently before either browser.
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin !== origin)
        return route.abort();
      return route.continue({
        headers: {
          ...route.request().headers(),
          authorization:
            "Basic " + Buffer.from("owner:" + password).toString("base64"),
        },
      });
    });
    context.setDefaultTimeout(6000);
    const page = await context.newPage();
    await page.goto(origin + "/owner/");
    await page
      .getByText("Apri l’app dalla schermata Home per attivare gli avvisi.")
      .waitFor();
    assert.equal(await page.locator("#action").isVisible(), false);
    assert.equal(await page.locator("#install").isVisible(), true);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      true,
    );
    await page.screenshot({
      path: path.join(screenshotDirectory, "iphone.png"),
    });
    await context.addInitScript(
      ({ endpoint }) => {
        // WebKit mobile emulation cannot install a real iOS Home Screen app.
        // Simulate that display context and the permission/registration API.
        Object.defineProperty(navigator, "standalone", {
          configurable: true,
          value: true,
        });
        Object.defineProperty(window, "Notification", {
          configurable: true,
          value: { permission: "default" },
        });
        Object.defineProperty(window, "PushManager", {
          configurable: true,
          value: class {},
        });
        const registration = {
          scope: location.origin + "/owner/",
          pushManager: {
            getSubscription: async () => null,
            subscribe: async () => {
              if (!navigator.userActivation.isActive)
                throw Error("No direct gesture");
              return {
                endpoint,
                toJSON: () => ({ endpoint, keys: {} }),
                unsubscribe: async () => true,
              };
            },
          },
        };
        Object.defineProperty(navigator, "serviceWorker", {
          configurable: true,
          value: {
            register: async () => registration,
            ready: Promise.resolve(registration),
          },
        });
      },
      { endpoint },
    );
    await page.reload();
    await page
      .getByRole("button", {
        name: "Attiva su questo dispositivo",
        exact: true,
      })
      .tap();
    await page
      .getByRole("button", {
        name: "Disattiva su questo dispositivo",
        exact: true,
      })
      .waitFor();
    assert.equal(subscribed, true);
    await page.screenshot({
      path: path.join(screenshotDirectory, "iphone-enrolled.png"),
    });
    await page
      .getByRole("button", {
        name: "Disattiva su questo dispositivo",
        exact: true,
      })
      .tap();
    await page
      .getByRole("button", {
        name: "Attiva su questo dispositivo",
        exact: true,
      })
      .waitFor();
    assert.equal(subscribed, false);
  } finally {
    await browser.close();
  }
}
try {
  assert.equal((await fetch(origin + "/owner/")).status, 401);
  await desktop();
  await iphone();
  console.log(
    JSON.stringify({
      chromium:
        "opt-in, revoke, same-device status, staged demo, synthetic push and tap verified",
      webkit:
        "iPhone Home installation guidance, emulated standalone tap enrollment and revocation verified",
      actualPushes: 0,
      realCalls: 0,
    }),
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
}
