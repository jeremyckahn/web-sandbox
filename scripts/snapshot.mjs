// Boots the guest, runs one practice turn against a scripted model so that all
// of Pi is loaded and compiled, starts a new session, and saves the machine.
import { Bridge } from "../src/bridge.ts";
import { bootGuest } from "./vm-host.mjs";

export const COLS = 100;
export const ROWS = 30;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The emulated disk is slow, so read the tools an agent reaches for into the
// guest's memory now. The first use after that is quick.
const WARM_TOOLS = [
  "python3 -c 'import argparse, asyncio, csv, datetime, http.server, json, pathlib, random, sqlite3, subprocess, unittest, urllib.request'",
  "git --version",
  "git -C /tmp init -q practice && rm -rf /tmp/practice",
  "rg --version",
  "fd --version",
  "jq --version",
  "awk 'BEGIN { print 1 }' | sed s/1/2/ | sort | uniq -c | xargs echo",
  "find /workspace | grep -c . | head -1 | tail -1",
  "ls -la; date; diff /etc/hostname /etc/hostname; clear",
].join("; ");

/** A stand-in model: one bash call, then a short answer. */
function scriptedModel({ body }) {
  const answering = JSON.parse(body).messages.at(-1).role === "tool";
  const chunks = answering
    ? [{ delta: { content: "WARMUP " } }, { delta: { content: "DONE" } }, { delta: {}, finish_reason: "stop" }]
    : [
        {
          delta: {
            role: "assistant",
            tool_calls: [
              { index: 0, id: "warmup", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: WARM_TOOLS }) } },
            ],
          },
        },
        { delta: {}, finish_reason: "tool_calls" },
      ];
  const events = chunks.map(
    (chunk) =>
      `data: ${JSON.stringify({ id: "warmup", object: "chat.completion.chunk", choices: [{ index: 0, ...chunk }] })}\n\n`,
  );
  return new Response(events.join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

export async function takeSnapshot({ dir, bios, machine, log }) {
  const vm = await bootGuest({ dir, bios, machine });
  const bridge = new Bridge((bytes) => vm.serial_send_bytes(1, bytes), async (request) => scriptedModel(request));
  let screen = "";
  let lastOutput = Date.now();

  let kernelLog = "";
  vm.add_listener("serial0-output-byte", (byte) => (kernelLog += String.fromCharCode(byte)));
  vm.add_listener("serial1-output-byte", (byte) => bridge.receive(Uint8Array.of(byte)));
  const decoder = new TextDecoder();
  vm.add_listener("virtio-console0-output-bytes", (bytes) => {
    screen += decoder.decode(bytes, { stream: true });
    lastOutput = Date.now();
  });

  const waitFor = async (what, ready, seconds) => {
    log(`waiting for ${what}`);
    const deadline = Date.now() + seconds * 1000;
    while (!ready() || Date.now() - lastOutput < 2000 || !bridge.idle) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${what}.\nTerminal: ${JSON.stringify(screen.slice(-2000))}\nKernel: ${kernelLog.slice(-2000)}`);
      }
      await sleep(100);
    }
  };
  const type = (text) => {
    screen = "";
    vm.bus.send("virtio-console0-input-bytes", new TextEncoder().encode(text));
  };

  setTimeout(() => vm.bus.send("virtio-console0-resize", [COLS, ROWS]), 500);
  await waitFor("Pi to start", () => screen.includes("/workspace"), 400);
  const modes = screen.match(/\x1b\[\?\d+[hl]/g).filter((mode) => !mode.includes("2026"));
  type("warm up");
  await waitFor("the prompt", () => screen.includes("\x1b[?2026l"), 60);
  type("\r");
  await waitFor("the practice turn", () => screen.includes("DONE"), 180);
  type("/new");
  await waitFor("the command menu", () => screen.includes("\x1b[?2026l"), 60);
  type("\r");
  await waitFor("a new session", () => screen.includes("/workspace"), 60);
  // A new width makes Pi repaint everything, which gives a complete first screen.
  for (const cols of [COLS + 1, COLS]) {
    screen = "";
    vm.bus.send("virtio-console0-resize", [cols, ROWS]);
    await waitFor(`a repaint at ${cols} columns`, () => screen.includes("/workspace"), 60);
  }

  await vm.stop();
  const state = new Uint8Array(await vm.save_state());
  await vm.destroy();
  // What to show on a new terminal: the modes Pi set at startup, then its screen.
  return { state, screen: [...new Set(modes)].join("") + screen };
}
