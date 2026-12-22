/**
 * The page's end of the serial line described in vm/overlay/opt/bridge.py: it
 * turns the guest's requests into calls to `handler` and streams the responses
 * back. The snapshot builder uses it too, so keep it free of browser-only APIs.
 */
export type Handler = (request: GuestRequest, signal: AbortSignal) => Promise<Response>;

export interface GuestRequest {
  method: string;
  path: string;
  body: string;
}

type Outgoing =
  | { id: number; status: number; type: string }
  | { id: number; data: string }
  | { id: number; end: true }
  | { time: number; seed: string };

// The emulated UART holds 4096 bytes and drops the rest. A character takes at
// most 6 bytes in JSON, so lines this long always fit.
const MAX_CHARS = 600;

export class Bridge {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private readonly requests = new Map<number, AbortController>();
  private readonly write: (bytes: Uint8Array) => void;
  private readonly handler: Handler;
  private received = '';
  private queue: Outgoing[] = [];
  private awaitingAck = false;

  constructor(write: (bytes: Uint8Array) => void, handler: Handler) {
    this.write = write;
    this.handler = handler;
  }

  /** True when nothing is in flight, so that a snapshot can be taken. */
  get idle() {
    return !this.awaitingAck && !this.queue.length && !this.requests.size && !this.received;
  }

  /** Gives a freshly restored guest the current time and its own randomness. */
  greet() {
    const seed = crypto.getRandomValues(new Uint32Array(8)).join('-');
    this.send({ time: Date.now(), seed });
  }

  receive(bytes: Uint8Array) {
    const lines = (this.received + this.decoder.decode(bytes, { stream: true })).split('\n');
    this.received = lines.pop()!;
    for (const line of lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        console.warn('Ignored a malformed line from the guest:', line);
        continue;
      }
      if (message.ack) {
        this.awaitingAck = false;
        this.pump();
      } else if (message.cancel) {
        this.queue = this.queue.filter((queued) => !('id' in queued && queued.id === message.id));
        this.requests.get(message.id)?.abort();
        this.requests.delete(message.id);
      } else {
        void this.serve(message.id, message);
      }
    }
  }

  /** Cancels everything the guest is waiting for. */
  dispose() {
    for (const controller of this.requests.values()) controller.abort();
    this.requests.clear();
    this.queue = [];
  }

  private async serve(id: number, request: GuestRequest) {
    const controller = new AbortController();
    this.requests.set(id, controller);
    const { signal } = controller;
    const send = (message: Outgoing) => signal.aborted || this.send(message);
    let started = false;
    try {
      const response = await this.handler(request, signal);
      started = true;
      send({
        id,
        status: response.status,
        type: response.headers.get('content-type') ?? 'text/plain',
      });
      const decoder = new TextDecoder();
      if (response.body) {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          if (signal.aborted) return;
          send({ id, data: decoder.decode(chunk, { stream: true }) });
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      const body = JSON.stringify({ error: { message: String(error) } });
      if (!started) send({ id, status: 500, type: 'application/json' });
      send({ id, data: started ? `data: ${body}\n\n` : body });
    }
    send({ id, end: true });
    this.requests.delete(id);
  }

  private send(message: Outgoing) {
    const last = this.queue.at(-1);
    // The guest is slow, so output that is still waiting is sent as one piece.
    if ('data' in message && last && 'data' in last && last.id === message.id) {
      last.data += message.data;
    } else if (!('data' in message) || message.data) {
      this.queue.push(message);
    }
    this.pump();
  }

  private pump() {
    if (this.awaitingAck) return;
    let message = this.queue.shift();
    if (!message) return;
    if ('data' in message && message.data.length > MAX_CHARS) {
      let end = MAX_CHARS;
      // Don't cut a surrogate pair in half.
      if (/[\uD800-\uDBFF]/.test(message.data[end - 1]!)) end--;
      this.queue.unshift({ id: message.id, data: message.data.slice(end) });
      message = { id: message.id, data: message.data.slice(0, end) };
    }
    this.awaitingAck = true;
    this.write(this.encoder.encode(JSON.stringify(message) + '\n'));
  }
}
