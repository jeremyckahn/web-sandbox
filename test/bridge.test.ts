import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bridge, type Handler } from '../src/bridge.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A guest that acks every line, as vm/overlay/opt/bridge.py does. */
function connect(handler: Handler, { ack = true } = {}) {
  const lines: any[] = [];
  let longest = 0;
  const say = (message: unknown) =>
    bridge.receive(new TextEncoder().encode(JSON.stringify(message) + '\n'));
  const bridge: Bridge = new Bridge((bytes) => {
    longest = Math.max(longest, bytes.length);
    lines.push(JSON.parse(new TextDecoder().decode(bytes)));
    if (ack) queueMicrotask(() => say({ ack: 1 }));
  }, handler);
  const text = () => lines.map((line) => line.data ?? '').join('');
  return { bridge, lines, say, text, longest: () => longest };
}

test('carries a request to the handler and its response back', async () => {
  const guest = connect(async ({ method, path, body }) => {
    return new Response(`${method} ${path} ${body}`, { status: 201 });
  });
  guest.say({ id: 7, method: 'POST', path: '/x', body: 'hi' });
  await tick();
  assert.equal(guest.lines[0].status, 201);
  assert.equal(guest.text(), 'POST /x hi');
  assert.deepEqual(guest.lines.at(-1), { id: 7, end: true });
  assert.ok(guest.bridge.idle);
});

test('splits long data to fit the UART without breaking characters', async () => {
  const body = 'a' + '😀"\u0001é'.repeat(3000);
  const guest = connect(async () => new Response(body));
  guest.say({ id: 1, method: 'GET', path: '/', body: '' });
  await tick();
  assert.equal(guest.text(), body);
  assert.ok(guest.longest() < 4096, `longest line was ${guest.longest()}`);
  assert.ok(guest.lines.every((line) => !line.data || line.data.isWellFormed()));
});

test('waits for an ack and merges the data that piled up', async () => {
  const chunks = ['one ', 'two ', 'three'].map((text) => new TextEncoder().encode(text));
  const guest = connect(async () => new Response(ReadableStream.from(chunks)), { ack: false });
  guest.say({ id: 1, method: 'GET', path: '/', body: '' });
  await tick();
  assert.equal(guest.lines.length, 1);
  guest.say({ ack: 1 });
  assert.equal(guest.lines[1].data, 'one two three');
});

test('aborts the handler when the guest cancels', async () => {
  let signal!: AbortSignal;
  const guest = connect(async (_request, abort) => {
    signal = abort;
    return new Promise(() => {});
  });
  guest.say({ id: 1, method: 'GET', path: '/', body: '' });
  guest.say({ id: 1, cancel: true });
  assert.ok(signal.aborted);
  assert.ok(guest.bridge.idle);
});

test('reports a handler failure as an error response', async () => {
  const guest = connect(async () => {
    throw new Error('boom');
  });
  guest.say({ id: 1, method: 'GET', path: '/', body: '' });
  await tick();
  assert.equal(guest.lines[0].status, 500);
  assert.match(guest.text(), /boom/);
});

test('accepts requests split at any byte, and ignores garbage', async () => {
  const guest = connect(async ({ body }) => new Response(body));
  const bytes = new TextEncoder().encode(
    'garbage\n' + JSON.stringify({ id: 1, method: 'POST', path: '/', body: 'né😀' }) + '\n',
  );
  for (const byte of bytes) guest.bridge.receive(Uint8Array.of(byte));
  await tick();
  assert.equal(guest.text(), 'né😀');
});
