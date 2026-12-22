// Boots the guest under v86 in Node, for taking the snapshot.
import { readFileSync, openAsBlob } from "node:fs";
import { V86 } from "v86";

// v86 reads File-backed disks with the browser's FileReader, which Node lacks.
// The disk must be a File here too: the snapshot's format depends on it.
globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((result) => {
      this.result = result;
      this.onload?.({ target: this });
    });
  }
};

const buffer = (path) => {
  const data = readFileSync(path);
  return { buffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
};

export async function bootGuest({ dir, bios, machine }) {
  return new V86({
    ...machine,
    wasm_path: new URL("../node_modules/v86/build/v86.wasm", import.meta.url).pathname,
    bios: buffer(`${bios}/seabios.bin`),
    vga_bios: buffer(`${bios}/vgabios.bin`),
    bzimage: buffer(`${dir}/vmlinuz`),
    initrd: buffer(`${dir}/initramfs`),
    hda: { buffer: new File([await openAsBlob(`${dir}/disk.img`)], "disk.img"), async: true },
    cmdline:
      "root=/dev/sda rootfstype=ext4 rw modules=sd-mod,ext4 " +
      "console=ttyS0 tsc=reliable mitigations=off random.trust_cpu=on",
    autostart: true,
  });
}
