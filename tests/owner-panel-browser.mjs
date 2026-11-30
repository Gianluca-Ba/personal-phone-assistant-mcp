// Loopback browser regression for the real authenticated form and Voice gate.
// No credentials or transport from any deployed environment are used.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { syntheticOwnerCall } from "../scripts/owner-panel-fixture.mjs";

const { chromium, webkit } = createRequire(import.meta.url)(
  process.env.OWNER_PLAYWRIGHT || process.env.OAUTH_PLAYWRIGHT || "playwright",
);
const stages = new Map();
const password = crypto.randomUUID();
const server = createServer(async (req, res) => {
  const stage = stages.get(req.url);
  if (!stage) return res.writeHead(404).end();
  try {
    const init = { method: req.method, headers: req.headers };
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      init.body = Buffer.concat(chunks);
    }
    const out = await stage.serve(new Request(origin + req.url, init));
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(await out.text());
  } catch {
    res.writeHead(500).end("Synthetic panel error.");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;

async function pending() {
  const stage = await syntheticOwnerCall(origin, password, undefined, {
    realtime: true,
  });
  stages.set(new URL(stage.url).pathname, stage);
  const decision = stage.tool().then(() => stage.acknowledgeToolOutput());
  return { stage, decision };
}

async function exercise(engine, executablePath) {
  const browser = await engine.launch({ executablePath });
  try {
    const context = await browser.newContext({
      httpCredentials: { origin, username: "owner", password },
    });
    // The headless WebKit runner has no native HTTP authentication dialog.
    // Supply the synthetic credential without changing request methods or Origin.
    if (engine === webkit)
      await context.setExtraHTTPHeaders({
        Authorization: "Basic " + btoa("owner:" + password),
      });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    const fixed = await pending();
    await page.goto(fixed.stage.url);
    const [fixedResponse] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url() === fixed.stage.url,
      ),
      page
        .getByRole("button", {
          name: "Chiedi il totale senza accettare il prezzo",
        })
        .click(),
    ]);
    assert.equal(fixedResponse.status(), 303);
    assert.equal(await fixedResponse.request().headerValue("origin"), origin);
    await fixed.decision;
    await page.getByText("Scelta registrata.").waitFor();

    const custom = await pending();
    await page.goto(custom.stage.url);
    const question = page.getByRole("textbox", {
      name: "La tua domanda per l’interlocutore",
    });
    const sample = "Il costo include la tariffa base? 日本語で答えられますか？";
    await question.fill(sample);
    const poll = await page.waitForResponse(
      (r) => r.url() === custom.stage.url && r.status() === 204,
    );
    assert.equal(
      await poll.request().headerValue("x-owner-panel-state"),
      "waiting",
    );
    assert.equal(await question.inputValue(), sample);
    assert.equal(
      await question.evaluate((e) => e === document.activeElement),
      true,
    );
    const [customResponse] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url() === custom.stage.url,
      ),
      page.getByRole("button", { name: "Invia la tua domanda" }).click(),
    ]);
    assert.equal(customResponse.status(), 303);
    await custom.decision;
    await page.getByText("Scelta registrata.").waitFor();
    const output = custom.stage.fixture.b.voice.frames.find(
      (f) => f.item?.type === "function_call_output",
    );
    assert.equal(JSON.parse(output.item.output).question, sample);
    assert.equal(await page.getByText(sample, { exact: true }).count(), 0);
    console.log(
      `${engine.name()}: native same-origin POSTs return 303, polling preserves the focused draft, and the synthetic provider receives one custom question.`,
    );
  } finally {
    await browser.close();
  }
}

try {
  await exercise(
    chromium,
    process.env.OWNER_CHROMIUM || process.env.OAUTH_CHROMIUM,
  );
  await exercise(webkit, process.env.OWNER_WEBKIT || process.env.OAUTH_WEBKIT);
} finally {
  for (const stage of stages.values()) await stage.fixture.cleanup();
  server.close();
}
