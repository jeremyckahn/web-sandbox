// Builds public/vm: the disk image, the warmed-up snapshot, and a manifest.
//   --native   build the root filesystem here (root on x86-64 Linux), not in Docker
//   --snapshot reuse the existing disk image and only redo the snapshot
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import { COLS, ROWS, takeSnapshot } from "./snapshot.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const cache = `${root}.cache`;
const dir = `${cache}/vm`;
const bios = `${cache}/bios`;
const out = `${root}public/vm`;
const args = process.argv.slice(2);
const log = (message) => console.log(`[vm] ${message}`);

const BIOS_URL = "https://raw.githubusercontent.com/copy/v86/master/bios";
const BIOS_SHA256 = {
  "seabios.bin": "73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98",
  "vgabios.bin": "a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880",
};

for (const path of [dir, bios, out]) mkdirSync(path, { recursive: true });

for (const [name, expected] of Object.entries(BIOS_SHA256)) {
  const path = `${bios}/${name}`;
  if (!existsSync(path)) {
    log(`downloading ${name}`);
    const response = await fetch(`${BIOS_URL}/${name}`);
    if (!response.ok) throw new Error(`${response.status} for ${response.url}`);
    writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  }
  const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (actual !== expected) {
    rmSync(path);
    throw new Error(`${name} has an unexpected checksum: ${actual}`);
  }
}

if (!args.includes("--snapshot")) {
  log("building the root filesystem");
  if (args.includes("--native")) {
    execFileSync("sh", [`${root}vm/build-rootfs.sh`, dir], { stdio: "inherit" });
  } else {
    const inside = "apk add -q e2fsprogs npm && sh /src/build-rootfs.sh /out";
    execFileSync(
      "docker",
      ["run", "--rm", "--platform", "linux/amd64", "-v", `${root}vm:/src:ro`, "-v", `${dir}:/out`,
        "alpine:3.23", "sh", "-c", inside],
      { stdio: "inherit" },
    );
  }
}

const machine = JSON.parse(readFileSync(`${root}src/machine.json`, "utf8"));
const { state, screen } = await takeSnapshot({ dir, bios, machine, log });

async function publish(name, source, size) {
  log(`compressing ${name}`);
  const hash = createHash("sha256");
  const path = `${out}/${name}.bin`;
  await pipeline(
    source,
    async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createGzip({ level: 6 }),
    createWriteStream(path),
  );
  return { size, download: statSync(path).size, hash: hash.digest("hex").slice(0, 16) };
}

const [disk, saved] = await Promise.all([
  publish("disk", createReadStream(`${dir}/disk.img`), statSync(`${dir}/disk.img`).size),
  publish("state", Readable.from([state]), state.length),
]);
writeFileSync(`${out}/manifest.json`, JSON.stringify({ disk, state: saved, cols: COLS, rows: ROWS, screen }, null, 2));
log(`done: disk ${(disk.download / 1e6).toFixed()} MB, snapshot ${(saved.download / 1e6).toFixed()} MB to download`);
process.exit();
