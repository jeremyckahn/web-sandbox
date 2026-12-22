/** The language model: consent-gated download, loading, and inference. */
import { LoggerWithoutDebug, Wllama, type Model } from '@wllama/wllama';
import wllamaWasm from '@wllama/wllama/esm/wasm/wllama.wasm?url';
import wllamaCompatWasm from '@wllama/wllama-compat/wasm/wllama.wasm?url';
import type { Handler } from './bridge';

export interface Preset {
  name: string;
  /** Pinned to a commit, so the file can't change after the user agreed to it. */
  url: string;
  size: number;
  license: string;
}

export const PRESETS: Preset[] = [
  {
    name: 'Gemma 4 E2B',
    url: 'https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf/resolve/675cff42a74c774d6cb76f76d8eacb49b48c9b93/gemma-4-E2B_q4_0-it.gguf',
    size: 3349516256,
    license: 'Apache 2.0',
  },
  {
    name: 'Gemma 4 E4B',
    url: 'https://huggingface.co/google/gemma-4-E4B-it-qat-q4_0-gguf/resolve/4b4a2c1d584be7264f87aac328a1bc739ce81b6c/gemma-4-E4B_q4_0-it.gguf',
    size: 5154941280,
    license: 'Apache 2.0',
  },
];

export type ModelStatus =
  | { state: 'none' }
  | { state: 'downloading'; name: string; loaded: number; total: number }
  | { state: 'loading'; name: string }
  | { state: 'ready'; name: string; activity?: string }
  | { state: 'error'; message: string };

const LAST_MODEL = 'model-url';
// Keep in step with contextWindow in vm/overlay/root/.pi/agent/models.json.
const CONTEXT = 16384;

export const nameOf = (url: string) =>
  PRESETS.find((preset) => preset.url === url)?.name ??
  decodeURIComponent(new URL(url).pathname.split('/').pop()!);

const errorResponse = (status: number, message: string) =>
  Response.json({ error: { message } }, { status });

export class LocalModel extends EventTarget {
  status: ModelStatus = { state: 'none' };
  private wllama = this.create();
  private download?: AbortController;
  /** Resolves when the current load ends, whether or not it worked. */
  private loading: Promise<void> = Promise.resolve();
  /** The model runs one request at a time; the rest wait here. */
  private lastRequest: Promise<void> = Promise.resolve();

  private create() {
    const wllama = new Wllama(
      { default: wllamaWasm },
      { logger: LoggerWithoutDebug, allowOffline: true },
    );
    // Without this, older browsers would fetch their build from a CDN.
    wllama.setCompat({ wasm: wllamaCompatWasm });
    return wllama;
  }

  private setStatus(status: ModelStatus) {
    this.status = status;
    this.dispatchEvent(new Event('change'));
  }

  async cached(): Promise<Model[]> {
    return this.wllama.modelManager.getModels();
  }

  async remove(url: string) {
    await (await this.cached()).find((model) => model.url === url)?.remove();
    if (localStorage.getItem(LAST_MODEL) === url) localStorage.removeItem(LAST_MODEL);
  }

  /** Loads the last used model if it is still on this device. Never downloads. */
  async restore() {
    const url = localStorage.getItem(LAST_MODEL);
    const model = url && (await this.cached()).find((candidate) => candidate.url === url);
    if (model) await this.load(nameOf(url), () => Promise.resolve(model));
  }

  /** Downloads a model unless it is cached. Only call this once the user agreed. */
  async loadUrl(url: string) {
    const name = nameOf(url);
    await this.load(name, async () => {
      const existing = (await this.cached()).find((model) => model.url === url);
      if (existing) return existing;
      // Ask the browser not to evict several gigabytes when space runs low.
      await navigator.storage.persist?.();
      this.download = new AbortController();
      const model = await this.wllama.modelManager.downloadModel(url, {
        signal: this.download.signal,
        progressCallback: ({ loaded, total }) =>
          this.setStatus({ state: 'downloading', name, loaded, total }),
      });
      return model;
    });
    if (this.status.state === 'ready') localStorage.setItem(LAST_MODEL, url);
  }

  async loadFile(file: File) {
    await this.load(file.name, async () => [file]);
  }

  cancelDownload() {
    this.download?.abort();
  }

  private load(name: string, getModel: () => Promise<Model | Blob[]>) {
    this.loading = (async () => {
      try {
        if (this.wllama.isModelLoaded()) {
          await this.wllama.exit();
          this.wllama = this.create();
        }
        this.setStatus({ state: 'loading', name });
        const model = await getModel();
        this.setStatus({ state: 'loading', name });
        await this.wllama.loadModel(model, {
          n_ctx: CONTEXT,
          n_parallel: 1,
          // Progress is reported once per batch, so keep batches fairly small.
          n_batch: 512,
          jinja: true,
        });
        this.setStatus({ state: 'ready', name });
      } catch (error) {
        const cancelled = this.download?.signal.aborted;
        // A failed load can leave the instance unusable.
        await this.wllama.exit().catch(() => {});
        this.wllama = this.create();
        console.error(error);
        this.setStatus(
          cancelled
            ? { state: 'none' }
            : { state: 'error', message: error instanceof Error ? error.message : String(error) },
        );
      } finally {
        this.download = undefined;
      }
    })();
    return this.loading;
  }

  /** Answers the guest's HTTP requests. This is all a sandbox can reach. */
  handle: Handler = async ({ method, path, body }, signal) => {
    if (method === 'GET' && path === '/v1/models') {
      return Response.json({ object: 'list', data: [{ id: 'local', object: 'model' }] });
    }
    if (method !== 'POST' || path !== '/v1/chat/completions') {
      return errorResponse(404, 'Only the local model is reachable from this sandbox.');
    }
    await this.loading;
    if (this.status.state !== 'ready') {
      return errorResponse(400, 'No model is loaded. Choose one with the button at the top right.');
    }

    const previous = this.lastRequest;
    let release!: () => void;
    this.lastRequest = new Promise((resolve) => (release = resolve));
    await previous;
    if (signal.aborted) {
      release();
      return errorResponse(499, 'Cancelled');
    }
    const encoder = new TextEncoder();
    const events = this.complete(JSON.parse(body), signal);
    return new Response(
      new ReadableStream({
        async start(controller) {
          try {
            for await (const event of events) {
              controller.enqueue(encoder.encode(`data: ${event}\n\n`));
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          } finally {
            release();
          }
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };

  private async *complete(request: any, signal: AbortSignal) {
    const { name } = this.status as { name: string };
    const activity = (text?: string) =>
      this.setStatus({ state: 'ready', name, ...(text && { activity: text }) });
    const { model: _model, ...params } = request;
    activity('Reading');
    try {
      const chunks = await this.wllama.createChatCompletion({
        ...(params as { messages: [] }),
        stream: true,
        return_progress: true,
        abortSignal: signal,
      });
      let firstToken = 0;
      let tokens = 0;
      for await (const chunk of chunks as AsyncIterable<any>) {
        const progress = chunk.prompt_progress;
        if (progress) {
          activity(`Reading ${Math.round((100 * progress.processed) / progress.total)}%`);
          continue;
        }
        const seconds = (Date.now() - (firstToken ||= Date.now())) / 1000;
        if (seconds > 0.5) activity(`Writing, ${(tokens / seconds).toFixed(1)} tokens/s`);
        tokens++;
        yield JSON.stringify(chunk);
      }
      yield '[DONE]';
    } finally {
      if (this.status.state === 'ready') activity();
    }
  }
}
