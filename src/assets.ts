/**
 * The guest's disk and snapshot. Each is downloaded once, unpacked into the
 * origin private file system, and read from there afterwards, online or not.
 */
interface Asset {
  size: number;
  download: number;
  hash: string;
}

export interface Manifest {
  disk: Asset;
  state: Asset;
  cols: number;
  rows: number;
  screen: string;
}

export interface VmAssets extends Omit<Manifest, 'disk' | 'state'> {
  disk: File;
  state: File;
}

const BASE = `${import.meta.env.BASE_URL}vm/`;

export async function loadVmAssets(onProgress: (fraction: number) => void): Promise<VmAssets> {
  const response = await fetch(`${BASE}manifest.json`);
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('The VM image is missing. Build it with "npm run build:vm".');
  }
  const manifest: Manifest = await response.json();
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle('vm', { create: true });

  const fileName = (name: 'disk' | 'state') => `${name}-${manifest[name].hash}`;
  const current = new Set([fileName('disk'), fileName('state')]);
  const total = manifest.disk.download + manifest.state.download;
  let received = 0;

  async function get(name: 'disk' | 'state'): Promise<File> {
    const asset = manifest[name];
    const handle = await directory.getFileHandle(fileName(name), { create: true });
    const existing = await handle.getFile();
    // createWritable() only replaces the file on close, so a file of the right
    // size is complete.
    if (existing.size === asset.size) {
      received += asset.download;
      onProgress(received / total);
      return existing;
    }
    const download = await fetch(`${BASE}${name}.bin`);
    if (!download.ok) throw new Error(`Could not download the VM ${name} (${download.status}).`);
    await download
      .body!.pipeThrough(
        new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          transform(chunk, controller) {
            received += chunk.length;
            onProgress(received / total);
            controller.enqueue(chunk);
          },
        }),
      )
      .pipeThrough(new DecompressionStream('gzip'))
      .pipeTo(await handle.createWritable());
    const file = await handle.getFile();
    if (file.size !== asset.size) throw new Error(`The VM ${name} is damaged.`);
    return file;
  }

  const [disk, state] = await Promise.all([get('disk'), get('state')]);
  for await (const name of (directory as any).keys()) {
    // Another tab may still be using an older version; leave it for next time.
    if (!current.has(name)) await directory.removeEntry(name).catch(() => {});
  }
  return { ...manifest, disk, state };
}
