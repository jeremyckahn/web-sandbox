// Drives the built app in Chromium: npm run build && npm run test:e2e
// Needs no model. Set CHROMIUM to use a particular browser binary.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { preview } from "vite";

let server, browser, context, page;
const requests = [];

before(async () => {
  server = await preview({ preview: { port: 4179 }, logLevel: "error" });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  context = await browser.newContext({ viewport: { width: 1100, height: 700 }, permissions: [] });
  context.on("request", (request) => requests.push(request.url()));
  page = await context.newPage();
  page.on("pageerror", (error) => console.log("page error:", error.message));
  await page.goto("http://localhost:4179/");
});

after(async () => {
  await browser?.close();
  await server?.close();
});

const terminal = () => page.locator(".sandbox:not([hidden])");
const rows = () => terminal().locator(".xterm-rows").innerText();
const shows = (text, timeout = 30_000) =>
  page.waitForFunction(
    (wanted) => document.querySelector(".sandbox:not([hidden]) .xterm-rows")?.innerText.replaceAll('\u00a0', ' ').includes(wanted),
    text,
    { timeout },
  );
const run = async (command, expected) => {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await shows(expected);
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
  await page.locator("#cancel").click();
  assert.match(await rows(), /workspace/);
  assert.deepEqual(requests.filter((url) => !url.startsWith("http://localhost:4179/") && /^http/.test(url)), []);
});

test("has a corrected clock, a loopback-only network, and working tools", async () => {
  await toShell();
  await run("clear; ls /sys/class/net | xargs echo NET", "NET lo\n");
  const year = new Date().getUTCFullYear();
  await run("clear; date -u +DATE-%Y-%m-%d", `DATE-${year}-${new Date().toISOString().slice(5, 10)}`);
  await run("clear; python3 -c 'print(6*7*1000)'", "42000");
  await run("clear; python3 -c \"import urllib.request as u; print(u.urlopen('http://127.0.0.1:8080/v1/models').read())\"", '"id":"local"');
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

test("works offline after the first visit", async () => {
  await server.close();
  server = undefined;
  await context.setOffline(true);
  await page.reload();
  await page.locator(".sandbox[data-ready]").waitFor({ timeout: 60_000 });
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
});
