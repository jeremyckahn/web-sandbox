// Drives the built app in Chromium: npm run build && npm run test:e2e
// Needs no model. Set CHROMIUM to use a particular browser binary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:http";
import { extname } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";

const PORT = 4179;
const ORIGIN = `http://localhost:${PORT}`;
const SITE = `${ORIGIN}/web-sandbox/`;
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** Serves dist as GitHub Pages does: under a subpath, without isolation headers. */
const pages = createServer((request, response) => {
  const path = new URL(request.url, ORIGIN).pathname.replace(/\/$/, "/index.html");
  const file = path.replace(/^\/web-sandbox\//, "dist/");
  if (file === path || file.includes("..") || !existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(response);
});

let browser, context, page;
const requests = [];

before(async () => {
  await new Promise((resolve) => pages.listen(PORT, resolve));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  context = await browser.newContext({ viewport: { width: 1100, height: 700 }, permissions: [] });
  context.on("request", (request) => requests.push(request.url()));
  page = await context.newPage();
  page.on("pageerror", (error) => console.log("page error:", error.message));
  await page.goto(SITE);
});

after(async () => {
  await browser?.close();
  stopServer();
});

const stopServer = () => {
  pages.close();
  pages.closeAllConnections();
};
const terminal = () => page.locator(".sandbox:not([hidden])");
const rows = () => terminal().locator(".xterm-rows").innerText();
const shows = (text, timeout = 30_000) =>
  page.waitForFunction(
    (wanted) => document.querySelector(".sandbox:not([hidden]) .xterm-rows")?.innerText.replaceAll('\u00a0', ' ').includes(wanted),
    text,
    { timeout },
  );
const run = async (command, expected, timeout) => {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await shows(expected, timeout);
};
/** Leaves Pi for the plain shell. */
const toShell = async () => {
  await terminal().click();
  await page.keyboard.press("Control+D");
  await shows("plain shell");
};

test("starts with Pi on screen, and asks before downloading a model", async () => {
  await page.locator("dialog[open]").waitFor({ timeout: 120_000 });
  assert.match(await page.locator("#consent").innerText(), /download 3\.3 GB from huggingface\.co/);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  await page.locator("#cancel").click();
  assert.match(await rows(), /workspace/);
  assert.deepEqual(requests.filter((url) => !url.startsWith(SITE) && /^http/.test(url)), []);
});

test("has a corrected clock, a loopback-only network, and working tools", async () => {
  await toShell();
  await run("clear; ls /sys/class/net | xargs echo NET", "NET lo\n");
  const year = new Date().getUTCFullYear();
  await run("clear; date -u +DATE-%Y-%m-%d", `DATE-${year}-${new Date().toISOString().slice(5, 10)}`);
  await run("clear; python3 -c 'print(6*7*1000)'", "42000");
  await run("clear; python3 -c \"import urllib.request as u; print(u.urlopen('http://127.0.0.1:8080/v1/models').read())\"", '"id":"local"', 60_000);
});

test("loses no input when it comes faster than the guest reads it", async () => {
  // One paste per character, all before the guest gets to run again.
  const text = "0123456789".repeat(50);
  await page.keyboard.type("clear; printf ");
  await terminal().locator("textarea").evaluate((textarea, characters) => {
    for (const character of characters) {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", character);
      textarea.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
    }
  }, text);
  await run(" | md5sum | cut -c1-32", createHash("md5").update(text).digest("hex"));
});

test("keeps sandboxes apart", async () => {
  await run("clear; touch /workspace/mine; ls /workspace | sed s/^/FOUND-/", "FOUND-mine");
  await page.locator("#new").click();
  await page.locator(".sandbox:not([hidden])[data-ready]").waitFor();
  await toShell();
  await run("clear; ls /workspace | wc -l | xargs echo FILES", "FILES 0");
});

test("destroys a sandbox and its worker when closed", async () => {
  const workers = page.workers().filter((worker) => worker.url().includes("vm.worker")).length;
  assert.equal(workers, 2);
  await page.getByRole("button", { name: "Destroy Sandbox 2" }).click();
  await page.waitForTimeout(500);
  assert.equal(page.workers().filter((worker) => worker.url().includes("vm.worker")).length, 1);
  await shows("FOUND-mine");
});

test("can be installed", async () => {
  const devtools = await context.newCDPSession(page);
  const { errors, data } = await devtools.send("Page.getAppManifest");
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(data).display, "standalone");
  const { installabilityErrors } = await devtools.send("Page.getInstallabilityErrors");
  // Playwright's contexts are incognito, where nothing can be installed.
  assert.deepEqual(installabilityErrors.map(({ errorId }) => errorId).filter((id) => id !== "in-incognito"), []);
});

test("works offline after the first visit", async () => {
  stopServer();
  await context.setOffline(true);
  await page.reload();
  await page.locator(".sandbox[data-ready]").waitFor({ timeout: 60_000 });
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
});

test("falls back to the previous VM image when an update can't be downloaded", async () => {
  await page.evaluate(async () => {
    const [name] = await caches.keys();
    const cache = await caches.open(name);
    const url = new URL("vm/manifest.json", location.href);
    const manifest = await (await cache.match(url)).json();
    manifest.disk.hash = manifest.state.hash = "newer";
    await cache.put(url, Response.json(manifest));
  });
  await page.reload();
  await page.locator(".sandbox[data-ready]").waitFor({ timeout: 60_000 });
});
