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
const desktopEndpoint = "https://web.push.apple.com/local-desktop";
const iphoneEndpoint = "https://web.push.apple.com/local-iphone";
const key = createECDH("prime256v1").generateKeys().toString("base64url");
const demoPath = "/owner/calls/" + randomUUID();
const password = randomUUID();
const enrolled = new Set();
let nextDemoStatus;
let manualTestMode = false;
let nextTestStatus;
const manualTestRequests = [];
const calls = [];
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://fixture.invalid").pathname;
    const staticAsset = ownerPushAsset(pathname, {
      notificationSettings: true,
    });
    if (
      (["/owner/", "/owner/notifiche"].includes(pathname) || !staticAsset) &&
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
        body = manualTestMode
          ? { publicKey: key, simulated: false, testEnabled: true }
          : { publicKey: key, simulated: true, demoUrl: "/owner/push/demo" };
        break;
      case "/owner/push/subscribe":
        assert.ok(
          [desktopEndpoint, iphoneEndpoint].includes(
            data.subscription.endpoint,
          ),
        );
        if (enrolled.size >= 5 && !enrolled.has(data.subscription.endpoint)) {
          res.writeHead(409).end();
          return;
        }
        enrolled.add(data.subscription.endpoint);
        res.writeHead(204).end();
        return;
      case "/owner/push/status":
        body = { subscribed: enrolled.has(data.endpoint) };
        break;
      case "/owner/push/unsubscribe":
        enrolled.delete(data.endpoint);
        res.writeHead(204).end();
        return;
      case "/owner/push/demo":
        assert.deepEqual(data, {});
        if (nextDemoStatus) {
          res.writeHead(nextDemoStatus).end();
          nextDemoStatus = undefined;
          return;
        }
        body = { panelUrl: demoPath };
        break;
      case "/owner/push/test":
        assert.ok(manualTestMode);
        assert.deepEqual(data, { endpoint: iphoneEndpoint });
        assert.ok(enrolled.has(data.endpoint));
        manualTestRequests.push(data.endpoint);
        if (nextTestStatus === 404 || nextTestStatus === 410)
          enrolled.delete(data.endpoint);
        res.writeHead(nextTestStatus ?? 202).end();
        nextTestStatus = undefined;
        return;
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
      { endpoint: desktopEndpoint },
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
    assert.ok(enrolled.has(desktopEndpoint));
    await page.screenshot({
      path: path.join(screenshotDirectory, "desktop.png"),
    });
    await disable.click();
    await enable.waitFor();
    assert.equal(enrolled.has(desktopEndpoint), false);
    assert.equal(await page.evaluate(() => window.pushFixture.revoked), 1);
    // Subscribe again, then simulate a server-side revocation of this device.
    await enable.click();
    await disable.waitFor();
    enrolled.delete(desktopEndpoint);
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
    nextDemoStatus = 403;
    await demo.click();
    await page
      .getByText(
        "Il pannello ha rifiutato la richiesta. Ricarica questa pagina e riprova.",
      )
      .waitFor();
    assert.equal(page.url(), origin + "/owner/");
    await page
      .getByText(
        "Avvisi disattivati. Puoi attivarli anche su altri dispositivi.",
      )
      .waitFor();
    await demo.click();
    await page.waitForURL(origin + demoPath);
    assert.equal(
      calls.filter(([m, p]) => m === "POST" && p === "/owner/push/demo").length,
      2,
    );
    assert.deepEqual(errors, []);
    // Keep this device enrolled when a second browser joins.
    await page.goto(origin + "/owner/");
    await enable.click();
    await disable.waitFor();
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
    manualTestMode = true;
    await page.goto(origin + "/owner/notifiche");
    await page
      .getByText("Apri l’app dalla schermata Home per attivare gli avvisi.")
      .waitFor();
    assert.equal(await page.locator("#test-notification").isVisible(), false);
    assert.deepEqual(manualTestRequests, []);
    manualTestMode = false;
    await page.goto(origin + "/owner/");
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
        let localSubscription = null;
        const registration = {
          scope: location.origin + "/owner/",
          pushManager: {
            getSubscription: async () => localSubscription,
            subscribe: async () => {
              if (!navigator.userActivation.isActive)
                throw Error("No direct gesture");
              localSubscription = {
                endpoint,
                toJSON: () => ({ endpoint, keys: {} }),
                unsubscribe: async () => {
                  localSubscription = null;
                  return true;
                },
              };
              return localSubscription;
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
      { endpoint: iphoneEndpoint },
    );
    await page.reload();
    for (let i = 1; i <= 4; i++)
      enrolled.add("https://web.push.apple.com/local-extra-" + i);
    await page
      .getByRole("button", {
        name: "Attiva su questo dispositivo",
        exact: true,
      })
      .tap();
    await page
      .getByText(
        "Hai raggiunto il limite di dispositivi. Disattiva gli avvisi su uno dei dispositivi collegati e riprova.",
      )
      .waitFor();
    assert.equal(enrolled.has(iphoneEndpoint), false);
    for (let i = 1; i <= 4; i++)
      enrolled.delete("https://web.push.apple.com/local-extra-" + i);
    await page.getByRole("button", { name: "Riprova l’attivazione" }).tap();
    await page
      .getByRole("button", {
        name: "Disattiva su questo dispositivo",
        exact: true,
      })
      .waitFor();
    assert.deepEqual([...enrolled], [desktopEndpoint, iphoneEndpoint]);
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
    assert.deepEqual([...enrolled], [desktopEndpoint]);

    manualTestMode = true;
    await page.goto(origin + "/owner/notifiche");
    await page.getByRole("heading", { name: "Notifiche" }).waitFor();
    const enable = page.getByRole("button", {
      name: "Attiva su questo dispositivo",
    });
    const test = page.getByRole("button", { name: "Invia notifica di prova" });
    await enable.waitFor();
    assert.equal(await test.isVisible(), false);
    await enable.tap();
    await test.waitFor();
    assert.deepEqual(manualTestRequests, []);
    nextTestStatus = 429;
    await test.tap();
    await page
      .getByText(
        "La prova è momentaneamente limitata. Attendi prima di riprovare.",
      )
      .waitFor();
    await test.tap();
    await page
      .getByText(
        "Il servizio push ha accettato la prova. Controlla il Centro Notifiche di questo dispositivo.",
      )
      .waitFor();
    assert.deepEqual(manualTestRequests, [iphoneEndpoint, iphoneEndpoint]);
    nextTestStatus = 410;
    await test.tap();
    await page
      .getByText("L’iscrizione è scaduta. Riattiva gli avvisi e riprova.")
      .waitFor();
    await enable.waitFor();
    assert.equal(await test.isVisible(), false);
    assert.deepEqual([...enrolled], [desktopEndpoint]);
    assert.deepEqual(manualTestRequests, [
      iphoneEndpoint,
      iphoneEndpoint,
      iphoneEndpoint,
    ]);
    await enable.tap();
    await test.waitFor();
    nextTestStatus = 404;
    await test.tap();
    await page
      .getByText(
        "Questo dispositivo non risulta più collegato. Verifica l’attivazione degli avvisi.",
      )
      .waitFor();
    await enable.waitFor();
    assert.deepEqual([...enrolled], [desktopEndpoint]);
  } finally {
    await browser.close();
  }
}
try {
  assert.equal((await fetch(origin + "/owner/")).status, 401);
  assert.equal((await fetch(origin + "/owner/notifiche")).status, 401);
  await desktop();
  await iphone();
  console.log(
    JSON.stringify({
      chromium:
        "opt-in, revoke, same-device status, demo error and retry, synthetic push and tap verified",
      webkit:
        "iPhone Home installation guidance, concurrent enrollments, capacity and independent revocation, explicit production test on this device only",
      actualPushes: 0,
      realCalls: 0,
    }),
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
}
