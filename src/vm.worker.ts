/// <reference lib="webworker" />
/** Runs one virtual machine. Terminating the worker destroys the sandbox. */
import { V86 } from 'v86';
import machine from './machine.json';

export interface BootMessage {
  wasm: WebAssembly.Module;
  disk: File;
  state: ArrayBuffer;
}

export type ToVm =
  | ({ type: 'boot' } & BootMessage)
  | { type: 'terminal'; data: Uint8Array }
  | { type: 'serial'; data: Uint8Array }
  | { type: 'resize'; cols: number; rows: number };

export type FromVm =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'terminal'; data: Uint8Array }
  | { type: 'serial'; data: Uint8Array };

const post = (message: FromVm) => self.postMessage(message);
let vm: any;

function boot({ wasm, disk, state }: BootMessage) {
  vm = new V86({
    ...machine,
    wasm_fn: async (imports: WebAssembly.Imports) =>
      (await WebAssembly.instantiate(wasm, imports)).exports,
    // Reads come from the shared file. Writes stay in this worker's memory, so
    // sandboxes can't see each other and nothing outlives them.
    hda: { buffer: disk, async: true },
    initial_state: { buffer: state },
    autostart: true,
  } as any);

  vm.add_listener('virtio-console0-output-bytes', (data: Uint8Array) =>
    post({ type: 'terminal', data: data.slice() }),
  );

  let line: number[] = [];
  vm.add_listener('serial1-output-byte', (byte: number) => {
    line.push(byte);
    if (byte === 10) {
      post({ type: 'serial', data: Uint8Array.from(line) });
      line = [];
    }
  });

  vm.add_listener('emulator-started', () => post({ type: 'ready' }));
}

self.onmessage = ({ data: message }: MessageEvent<ToVm>) => {
  switch (message.type) {
    case 'boot':
      return boot(message);
    case 'terminal':
      return vm.bus.send('virtio-console0-input-bytes', message.data);
    case 'serial':
      return vm.serial_send_bytes(1, message.data);
    case 'resize':
      return vm.bus.send('virtio-console0-resize', [message.cols, message.rows]);
  }
};

self.addEventListener('unhandledrejection', ({ reason }) =>
  post({ type: 'error', message: String(reason) }),
);
