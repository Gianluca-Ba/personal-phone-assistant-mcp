// WebKit in an iPhone viewport. Default to a local, synthetic-only Worker.
// --https checks the dedicated installation without changing subscriptions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createTestHarness } from "wrangler";

const { devices, webkit } = createRequire(import.meta.url)(
  process.env.OWNER_PLAYWRIGHT || process.env.OAUTH_PLAYWRIGHT || "playwright",
);
const mode = process.argv[2] || "--local";
assert.ok(["--local", "--https"].includes(mode));

let origin, password, harness, browser, proxy, certDir;

async function useLocalStage() {
  const workerOrigin = "https://ppa-iphone-login.example.test";
  const key = createECDH("prime256v1");
  key.generateKeys();
  const scalar = Buffer.alloc(32);
  const privateKey = key.getPrivateKey();
  privateKey.copy(scalar, 32 - privateKey.length);
  password = randomUUID();
  harness = createTestHarness({
    workers: [
      {
        config: {
          name: "ppa-iphone-login",
          main: "staging/owner-push-worker.mjs",
          compatibility_date: "2026-10-01",
          compatibility_flags: ["nodejs_compat"],
          vars: {
            OWNER_PANEL_SECRET: password,
            OWNER_PANEL_ORIGIN: workerOrigin,
            OWNER_CLARIFICATION_MODE: "staging",
            OWNER_PUSH_MODE: "staging",
            OWNER_PUSH_TRANSPORT: "simulated",
            OWNER_PUSH_DEMO: "synthetic",
            OWNER_PUSH_VAPID_PUBLIC_KEY: key
              .getPublicKey()
              .toString("base64url"),
            OWNER_PUSH_VAPID_PRIVATE_KEY: scalar.toString("base64url"),
            OWNER_PUSH_VAPID_SUBJECT: workerOrigin,
            OWNER_PUSH_STORAGE_KEY: randomBytes(32).toString("base64url"),
          },
          durable_objects: {
            bindings: [
              { name: "VOICE_SESSIONS", class_name: "SyntheticPushCall" },
              {
                name: "OWNER_PUSH_REGISTRY",
                class_name: "SimulatedPushRegistry",
              },
            ],
          },
          migrations: [
            {
              tag: "v1",
              new_sqlite_classes: [
                "SyntheticPushCall",
                "SimulatedPushRegistry",
              ],
            },
          ],
        },
      },
    ],
  });
  await harness.listen();
  const worker = harness.getWorker("ppa-iphone-login");

  certDir = await mkdtemp(join(tmpdir(), "ppa-iphone-login-"));
  const keyFile = join(certDir, "key.pem");
  const certFile = join(certDir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { stdio: "ignore" },
  );
  proxy = createServer(
    { key: await readFile(keyFile), cert: await readFile(certFile) },
    async (req, res) => {
      try {
        const url = new URL(req.url, origin);
        const headers = new Headers();
        for (const name of [
          "accept",
          "cookie",
          "content-type",
          "origin",
          "x-owner-panel-state",
        ])
          if (req.headers[name]) headers.set(name, req.headers[name]);
        if (headers.get("origin") === origin)
          headers.set("origin", workerOrigin);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const response = await worker.fetch(
          workerOrigin + url.pathname + url.search,
          {
            method: req.method,
            headers,
            body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
            redirect: "manual",
          },
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        res.writeHead(500).end("Errore nella prova locale.");
      }
    },
  );
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  origin = "https://127.0.0.1:" + proxy.address().port;
}

async function useHostedStage() {
  const dir = join(homedir(), ".config/personal-phone-assistant/staging-push");
  const installation = JSON.parse(
    await readFile(join(dir, "installation.json"), "utf8"),
  );
  assert.match(
    installation.origin,
    /^https:\/\/ppa-owner-push-staging(?:-[a-f\d]{8})?\.barsaglini-gianluca\.workers\.dev$/,
  );
  origin = installation.origin;
  password = (await readFile(join(dir, "owner-password"), "utf8")).trim();
}

async function createContext() {
  const context = await browser.newContext({
    ...devices["iPhone 13"],
    ignoreHTTPSErrors: mode === "--local",
  });
  context.setDefaultTimeout(8000);
  await context.route(
    (url) => url.origin !== origin,
    (route) => route.abort(),
  );
  return context;
}

function form(page) {
  return {
    input: page.getByLabel("Password di staging"),
    button: page.getByRole("button", { name: "Accedi", exact: true }),
  };
}

async function completeLogin(page, target) {
  const login = form(page);
  await login.input.fill(password);
  await Promise.all([page.waitForURL(origin + target), login.button.click()]);
}

try {
  if (mode === "--local") await useLocalStage();
  else await useHostedStage();

  browser = await webkit.launch({
    executablePath: process.env.OWNER_WEBKIT || process.env.OAUTH_WEBKIT,
  });
  const context = await createContext();
  const page = await context.newPage();
  const signIn = await page.goto(origin + "/owner/");
  assert.equal(signIn.status(), 200);
  assert.equal(new URL(page.url()).pathname, "/owner/accesso");
  assert.equal(await signIn.headerValue("www-authenticate"), null);
  await page.getByRole("heading", { name: "Accedi al pannello" }).waitFor();

  const login = form(page);
  await login.input.waitFor();
  assert.ok((await login.input.boundingBox()).width <= 390);
  await login.button.click();
  assert.equal(new URL(page.url()).pathname, "/owner/accesso");
  assert.equal(
    await login.input.evaluate((field) => field.validity.valueMissing),
    true,
  );
  await login.input.fill(randomUUID());
  const [rejected] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === "/owner/accesso",
    ),
    login.button.click(),
  ]);
  assert.equal(rejected.status(), 401);
  assert.equal(await rejected.headerValue("www-authenticate"), null);
  await page.getByText("Password non valida. Riprova.").waitFor();
  await login.input.waitFor();
  assert.equal(await login.input.inputValue(), "");
  assert.equal(
    (await context.cookies(origin)).some((cookie) => cookie.httpOnly),
    false,
  );

  await completeLogin(page, "/owner/");
  await page.getByRole("heading", { name: "Avvisi delle chiamate" }).waitFor();
  const cookies = await context.cookies(origin);
  assert.ok(
    cookies.some(
      (cookie) =>
        cookie.name === "__Host-ppa-owner-stage" &&
        cookie.secure &&
        cookie.httpOnly &&
        cookie.sameSite === "Strict",
    ),
  );
  await page.reload();
  await page.getByRole("heading", { name: "Avvisi delle chiamate" }).waitFor();
  const config = await page.evaluate(() =>
    fetch("/owner/push/config").then((response) => response.json()),
  );
  assert.equal(config.simulated, true);

  await Promise.all([
    page.waitForURL(/\/owner\/calls\/[a-f0-9-]{36}$/),
    page.getByRole("button", { name: "Prova una domanda simulata" }).click(),
  ]);
  const target = new URL(page.url()).pathname;
  const unauthenticated = await createContext();
  const deepLink = await unauthenticated.newPage();
  await deepLink.goto(origin + target);
  assert.equal(new URL(deepLink.url()).pathname, "/owner/accesso");
  await completeLogin(deepLink, target);
  await deepLink
    .getByLabel("La tua domanda per l’interlocutore")
    .fill("Il totale include tutte le spese?");
  const [accepted] = await Promise.all([
    deepLink.waitForResponse(
      (r) =>
        r.request().method() === "POST" && new URL(r.url()).pathname === target,
    ),
    deepLink.getByRole("button", { name: "Invia la tua domanda" }).click(),
  ]);
  assert.equal(accepted.status(), 303);
  await deepLink.getByText("Scelta registrata.").waitFor();
  console.log(
    `WebKit iPhone 13 ${mode}: visible login, invalid retry, secure session across reload, and custom decision after deep-link sign-in verified.`,
  );
} catch (error) {
  const sanitized = password
    ? String(error.message).split(password).join("[redacted]")
    : String(error.message);
  console.error(sanitized);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await harness?.close();
  if (proxy) await new Promise((resolve) => proxy.close(resolve));
  if (certDir) await rm(certDir, { force: true, recursive: true });
}
