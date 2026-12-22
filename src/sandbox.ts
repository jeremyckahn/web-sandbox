import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import v86Wasm from 'v86/build/v86.wasm?url';
import type { VmAssets } from './assets';
import { Bridge, type Handler } from './bridge';
import type { FromVm, ToVm } from './vm.worker';
import VmWorker from './vm.worker?worker';

let compiled: Promise<WebAssembly.Module> | undefined;

/** One disposable machine and the terminal attached to it. */
export class Sandbox {
  readonly element = document.createElement('div');
  private readonly worker = new VmWorker();
  private readonly bridge: Bridge;
  private readonly fit = new FitAddon();
  private readonly terminal = new Terminal({
    fontFamily: 'ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace',
    fontSize: 14,
    theme: { background: '#101418', foreground: '#d5dbe1', cursor: '#d5dbe1' },
  });
  private readonly observer = new ResizeObserver(() => this.resize());
  private ready = false;
  private readonly typedEarly: Uint8Array[] = [];

  constructor(assets: VmAssets, handler: Handler) {
    this.element.className = 'sandbox';
    this.bridge = new Bridge((data) => this.send({ type: 'serial', data }), handler);
    this.terminal.loadAddon(this.fit);
    this.terminal.resize(assets.cols, assets.rows);
    this.terminal.write(assets.screen);

    const encoder = new TextEncoder();
    const input = (data: Uint8Array) =>
      this.ready ? this.send({ type: 'terminal', data }) : this.typedEarly.push(data);
    this.terminal.onData((data) => input(encoder.encode(data)));
    this.terminal.onBinary((data) => input(Uint8Array.from(data, (c) => c.charCodeAt(0))));
    this.terminal.onResize(({ cols, rows }) => this.send({ type: 'resize', cols, rows }));
    this.terminal.attachCustomKeyEventHandler((event) => {
      // Terminals send the same byte for Enter and Shift+Enter. Send Ctrl+J for
      // the latter, which Pi reads as a new line.
      if (event.key !== 'Enter' || !event.shiftKey) return true;
      if (event.type === 'keydown') input(encoder.encode('\n'));
      event.preventDefault();
      return false;
    });

    this.worker.onmessage = ({ data: message }: MessageEvent<FromVm>) => {
      if (message.type === 'terminal') this.terminal.write(message.data);
      else if (message.type === 'serial') this.bridge.receive(message.data);
      else if (message.type === 'error') this.fail(message.message);
      else this.start();
    };
    this.worker.onerror = (event) => this.fail(event.message);
    this.boot(assets).catch((error) => this.fail(String(error)));
  }

  private async boot(assets: VmAssets) {
    compiled ??= WebAssembly.compileStreaming(fetch(v86Wasm));
    const [wasm, state] = await Promise.all([compiled, assets.state.arrayBuffer()]);
    this.send({ type: 'boot', wasm, disk: assets.disk, state }, [state]);
  }

  private start() {
    if (this.ready) return;
    this.ready = true;
    this.element.dataset.ready = '';
    this.bridge.greet();
    this.resize();
    this.observer.observe(this.element);
    for (const data of this.typedEarly) this.send({ type: 'terminal', data });
  }

  private resize() {
    // A hidden terminal has no size to fit to.
    if (this.ready && this.element.offsetParent) this.fit.fit();
  }

  private fail(message: string) {
    this.terminal.write(`\r\n\x1b[31mThis sandbox stopped: ${message}\x1b[0m\r\n`);
  }

  private send(message: ToVm, transfer: Transferable[] = []) {
    this.worker.postMessage(message, transfer);
  }

  /** Attach to the page. xterm can only measure itself once it is visible. */
  open() {
    this.terminal.open(this.element);
  }

  focus() {
    this.resize();
    this.terminal.focus();
  }

  destroy() {
    this.observer.disconnect();
    this.worker.terminate();
    this.bridge.dispose();
    this.terminal.dispose();
    this.element.remove();
  }
}
