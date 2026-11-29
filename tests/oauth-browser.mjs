// Run directly. Serve local workerd over loopback TLS to exercise real first-party cookies.
// Set OAUTH_PLAYWRIGHT to a locally installed Playwright module entry point.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { createTestHarness } from "wrangler";

const { chromium, webkit, devices } = createRequire(import.meta.url)(
  process.env.OAUTH_PLAYWRIGHT || "playwright",
);
const issuer =
  "https://personal-phone-assistant-auth.barsaglini-gianluca.workers.dev";
const resource =
  "https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp";

const secret = "offline-fixture-owner-secret-32-characters";
const verifier = "v".repeat(64);
const screenshots = path.resolve(
  process.env.OAUTH_PREVIEW_DIR || ".wrangler/oauth-preview",
);
const harness = createTestHarness({
  workers: [
    {
      configPath: "workers/auth/wrangler.jsonc",
      secrets: { OWNER_LOGIN_SECRET: secret, OWNER_TOKEN_VERSION: "1" },
    },
  ],
});
const worker = harness.getWorker("personal-phone-assistant-auth");
await mkdir(screenshots, { recursive: true });
await harness.listen();

const tmp = await mkdtemp(path.join(tmpdir(), "ppa-oauth-browser-"));
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    path.join(tmp, "key.pem"),
    "-out",
    path.join(tmp, "cert.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
  ],
  { stdio: "ignore" },
);
let release;
const proxy = createServer(
  {
    key: await readFile(path.join(tmp, "key.pem")),
    cert: await readFile(path.join(tmp, "cert.pem")),
  },
  async (req, res) => {
    try {
      const url = new URL(req.url, localOrigin);
      if (url.pathname === "/callback") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Callback di prova ricevuto.");
        return;
      }
      if (
        ![
          "/authorize",
          "/consent/appearance.css",
          "/consent/interaction.js",
        ].includes(url.pathname)
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      const headers = new Headers();
      for (const name of ["accept", "cookie", "content-type", "origin"])
        if (req.headers[name]) headers.set(name, req.headers[name]);
      // Translate the synthetic, loopback-only TLS origin to the issuer in local workerd.
      if (headers.get("origin") === localOrigin) headers.set("origin", issuer);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await worker.fetch(
        new URL(url.pathname + url.search, issuer),
        {
          method: req.method,
          headers,
          body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
          redirect: "manual",
        },
      );
      if (req.method === "POST" && response.ok && release) await release;
      res.writeHead(
        response.status,
        Object.fromEntries(response.headers.entries()),
      );
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500);
      res.end();
    }
  },
);
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const localOrigin = "https://127.0.0.1:" + proxy.address().port;
const callback = localOrigin + "/callback";

async function exercise(browserType, browserOptions, contextOptions, label) {
  const browser = await browserType.launch(browserOptions);
  try {
    const clientResponse = await worker.fetch(issuer + "/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "App dimostrativa",
        redirect_uris: [callback],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(clientResponse.status, 201);
    const client = await clientResponse.json();
    const authorize = new URL("/authorize", localOrigin);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: callback,
      scope: "calls:read offline_access",
      state: "test-browser-state",
      resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const ctx = await browser.newContext({
      ...contextOptions,
      ignoreHTTPSErrors: true,
      serviceWorkers: "block",
    });
    // Block external navigation even if the test fixture is changed.
    await ctx.route(
      (url) => url.origin !== localOrigin,
      (route) => route.abort(),
    );
    let done;
    release = new Promise((r) => {
      done = r;
    });
    const pauseSuccess = () => done();
    const page = await ctx.newPage();
    await page.goto(authorize.href);
    await page
      .getByRole("heading", { name: "Collega il tuo assistente telefonico" })
      .waitFor();
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await page.screenshot({
      path: path.join(screenshots, label + ".png"),
      fullPage: true,
    });
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(":focus").getAttribute("name"), "secret");
    await page.keyboard.type("fixture-wrong-password");
    await page.keyboard.press("Enter");
    await page
      .getByRole("alert")
      .getByText("Segreto proprietario errato.", { exact: false })
      .waitFor();
    assert.equal(
      await page.getByLabel("Segreto proprietario").inputValue(),
      "",
    );
    assert.equal(await page.locator(":focus").getAttribute("name"), "secret");
    if (label === "iphone")
      await page.screenshot({
        path: path.join(screenshots, "iphone-error.png"),
        fullPage: true,
      });
    if (label === "iphone") {
      await ctx.clearCookies();
      await page.keyboard.type(secret);
      await page.keyboard.press("Enter");
      await page
        .getByRole("alert")
        .getByText("manca il cookie", { exact: false })
        .waitFor();
      assert.equal(await page.locator(":focus").getAttribute("id"), "retry");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Autorizza accesso" }).waitFor();
      await page.getByLabel("Segreto proprietario").focus();
    }
    await page.keyboard.type(secret);
    await page.keyboard.press("Enter");
    await page
      .getByRole("status")
      .getByText("Verifica dell’accesso in corso…")
      .waitFor();
    assert.ok(
      await page
        .getByRole("button", { name: "Autorizza accesso" })
        .isDisabled(),
    );
    pauseSuccess();
    await page
      .getByRole("status")
      .getByText("Accesso autorizzato.", { exact: false })
      .waitFor();
    if (label === "iphone")
      await page.screenshot({
        path: path.join(screenshots, "iphone-success.png"),
        fullPage: true,
      });
    await page.waitForURL(callback + "**");
    const callbackUrl = new URL(page.url());
    assert.equal(callbackUrl.searchParams.get("state"), "test-browser-state");
    const token = await worker.fetch(issuer + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callbackUrl.searchParams.get("code"),
        client_id: client.client_id,
        redirect_uri: callback,
        code_verifier: verifier,
        resource,
      }),
    });
    assert.equal(token.status, 200);
    const grant = await token.json();
    assert.equal(grant.scope, "calls:read offline_access");
    assert.ok(grant.refresh_token);
    console.log(
      label +
        " consent, keyboard, retry, busy state, success, PKCE callback passed",
    );
  } finally {
    await browser.close();
  }
}
try {
  await exercise(
    chromium,
    { executablePath: process.env.OAUTH_CHROMIUM },
    { viewport: { width: 1100, height: 920 } },
    "desktop",
  );
  await exercise(
    webkit,
    { executablePath: process.env.OAUTH_WEBKIT },
    devices["iPhone 13"],
    "iphone",
  );
} finally {
  proxy.closeAllConnections();
  await new Promise((r) => proxy.close(r));
  await harness.close();
  await rm(tmp, { recursive: true, force: true });
}
