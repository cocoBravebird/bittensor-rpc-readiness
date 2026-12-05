import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, probe } from './probe.mjs';

const TEST = '0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105';
const MAIN = '0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03';
const HEAD = '0xc15e65e73d71904d9206c7b14735151abec03aba9cb034ced769518e293a290f';
const HEADER = { number: '0x8308b4', parentHash: TEST, stateRoot: MAIN, extrinsicsRoot: HEAD };
const RPC = {
  chain_getBlockHash: TEST,
  system_chain: 'Bittensor',
  chain_getFinalizedHead: HEAD,
  chain_getHeader: HEADER,
  state_getRuntimeVersion: { specVersion: 498 },
};

function fake({ results = {}, transform, disconnect, stallOpen = false, realtime = false, earlyWake = false } = {}) {
  let time = 0;
  const now = realtime ? () => performance.now() : () => time;
  const calls = [];
  let closed = false;
  let sleeps = 0;
  class FakeWebSocket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      if (!stallOpen) queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    send(payload) {
      const request = JSON.parse(payload);
      calls.push({ request, at: now() });
      queueMicrotask(() => {
        if (disconnect === request.method) {
          this.close();
          return;
        }
        const reply = { jsonrpc: '2.0', id: request.id, result: { ...RPC, ...results }[request.method] };
        const message = transform ? transform(reply, request) : JSON.stringify(reply);
        if (message !== null) this.dispatchEvent(new MessageEvent('message', { data: message }));
      });
    }
    close() {
      closed = true;
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  const dependencies = { WebSocketImpl: FakeWebSocket, timeoutMs: 50 };
  if (!realtime) Object.assign(dependencies, {
    now,
    pause: async ms => { time += earlyWake && sleeps++ === 0 ? ms - 20 : ms; },
  });
  return { calls, isClosed: () => closed, run: (args = []) => probe(parseArgs(args), dependencies) };
}

test('matches the genesis and anchors both reads to the single finalized hash', async () => {
  const peer = fake({ earlyWake: true });
  const report = await peer.run(['--expect-spec', '498']);
  assert.deepEqual(peer.calls.map(row => [row.request.id, row.request.method, row.request.params]), [
    [1, 'chain_getBlockHash', [0]],
    [2, 'system_chain', []],
    [3, 'chain_getFinalizedHead', []],
    [4, 'chain_getHeader', [HEAD]],
    [5, 'state_getRuntimeVersion', [HEAD]],
  ]);
  assert.ok(peer.calls.every(row => row.request.jsonrpc === '2.0'));
  assert.deepEqual(peer.calls.map(row => row.at), [0, 1050, 2100, 3150, 4200]);
  assert.deepEqual(report, {
    status: 'pass', exitCode: 0, endpointOrigin: 'wss://test.finney.opentensor.ai',
    chain: 'Bittensor', genesis: { expected: TEST, observed: TEST },
    finalized: { hash: HEAD, height: '8587444', numberHex: '0x8308b4' },
    runtime: { expectedSpecVersion: 498, specVersion: 498 },
  });
  assert.ok(peer.isClosed());
});

test('enforces 1050 ms between consecutive sends with the default real clock and sleep', async () => {
  const peer = fake({ realtime: true });
  assert.equal((await peer.run()).exitCode, 0);
  assert.equal(peer.calls.length, 5);
  for (let i = 1; i < peer.calls.length; i++) {
    assert.ok(peer.calls[i].at - peer.calls[i - 1].at >= 1050);
  }
});

test('fails closed at genesis on mainnet even if its chain label is also Bittensor', async () => {
  const peer = fake({ results: { chain_getBlockHash: MAIN, system_chain: 'Bittensor' } });
  const report = await peer.run();
  assert.equal(report.exitCode, 3);
  assert.deepEqual(report.genesis, { expected: TEST, observed: MAIN });
  assert.deepEqual(report.error, { reason: 'genesis_mismatch', method: 'chain_getBlockHash' });
  assert.equal(report.chain, null);
  assert.equal(peer.calls.length, 1);
  assert.ok(peer.isClosed());
});

test('accepts explicit endpoint and genesis and removes the path and query from the report', async () => {
  const peer = fake({ results: { chain_getBlockHash: MAIN } });
  const report = await peer.run([
    '--endpoint', 'wss://example.test/secret-route?auth=private-token',
    '--expect-genesis', MAIN.toUpperCase(),
  ]);
  assert.equal(report.exitCode, 0);
  assert.equal(report.genesis.observed, MAIN);
  assert.equal(report.endpointOrigin, 'wss://example.test');
  assert.doesNotMatch(JSON.stringify(report), /secret-route|private-token|auth=/);
  assert.equal(report.runtime.expectedSpecVersion, null);

  for (const label of ['private-token', 'wss://example.test/secret-route?auth=private-token']) {
    const echo = await fake({ results: { system_chain: label } })
      .run(['--endpoint', 'wss://example.test/secret-route?auth=private-token']);
    assert.equal(echo.chain, '[redacted]');
  }
});

test('retains the finalized anchor when the expected spec version differs', async () => {
  const report = await fake().run(['--expect-spec', '499']);
  assert.equal(report.exitCode, 4);
  assert.equal(report.finalized.hash, HEAD);
  assert.deepEqual(report.runtime, { expectedSpecVersion: 499, specVersion: 498 });
  assert.deepEqual(report.error, { reason: 'spec_mismatch', method: 'state_getRuntimeVersion' });
});

test('rejects invalid or missing result fields', async () => {
  for (const [method, result] of [
    ['chain_getBlockHash', '0x0'],
    ['system_chain', null],
    ['chain_getFinalizedHead', null],
    ['chain_getHeader', { ...HEADER, number: undefined }],
    ['chain_getHeader', { ...HEADER, stateRoot: undefined }],
    ['chain_getHeader', { ...HEADER, number: '0xnot-hex' }],
    ['state_getRuntimeVersion', {}],
    ['state_getRuntimeVersion', { specVersion: '498' }],
  ]) {
    const peer = fake({ results: { [method]: result } });
    const report = await peer.run();
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.error, { method, reason: 'invalid_result' });
    assert.equal(peer.calls.at(-1).request.method, method);
  }
});

test('validates the JSON-RPC envelope and keeps server error text private', async () => {
  for (const [reason, transform] of [
    ['invalid_json', () => '{broken'],
    ['invalid_envelope', r => JSON.stringify([r])],
    ['invalid_envelope', r => JSON.stringify({ ...r, jsonrpc: '1.0' })],
    ['id_mismatch', r => JSON.stringify({ ...r, id: String(r.id) })],
    ['id_mismatch', r => JSON.stringify({ ...r, id: r.id + 1 })],
    ['invalid_envelope', r => JSON.stringify({ jsonrpc: '2.0', id: r.id })],
    ['invalid_envelope', r => JSON.stringify({ ...r, error: { code: -32000, message: 'both present' } })],
    ['rpc_error', r => JSON.stringify({
      jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'wss://secret.test/path?credential=abc' },
    })],
  ]) {
    const report = await fake({ transform }).run();
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.error, { reason, method: 'chain_getBlockHash' });
    assert.doesNotMatch(JSON.stringify(report), /credential|secret.test/);
  }
});

test('times out on open and on an individual RPC, and detects a closed connection', async () => {
  const stalled = fake({ stallOpen: true });
  assert.deepEqual((await stalled.run()).error, { reason: 'timeout', method: null });
  assert.equal(stalled.calls.length, 0);
  assert.ok(stalled.isClosed());

  const silent = fake({ transform: (reply, request) => request.id === 3 ? null : JSON.stringify(reply) });
  assert.deepEqual((await silent.run()).error, { reason: 'timeout', method: 'chain_getFinalizedHead' });
  assert.equal(silent.calls.length, 3);
  assert.ok(silent.isClosed());

  const closed = fake({ disconnect: 'chain_getHeader' });
  assert.deepEqual((await closed.run()).error, { reason: 'connection_closed', method: 'chain_getHeader' });
  assert.equal(closed.calls.length, 4);
});

test('restricts cleartext WebSocket to loopback and rejects malformed expectations', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(parseArgs(['--endpoint', 'ws://' + host + ':9944/rpc']).endpoint.hostname, host);
  }
  for (const args of [
    ['--endpoint', 'ws://example.test/rpc'],
    ['--endpoint', 'https://example.test'],
    ['--endpoint', 'wss://user:pass@example.test'],
    ['--endpoint', 'wss://example.test/#fragment'],
    ['--expect-genesis', '0x1234'],
    ['--expect-spec', '4294967296'],
    ['--expect-spec', '-1'],
    ['--expect-spec', '3.5'],
    ['--expect-spec', '2', '--expect-spec', '3'],
  ]) assert.throws(() => parseArgs(args), { exitCode: 2 });
});

test('CLI returns a structured failure and nonzero process exit without echoing invalid input', () => {
  const path = fileURLToPath(new URL('./probe.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [path, '--endpoint', 'ws://example.test/private?key=secret'], {
    encoding: 'utf8', timeout: 3000,
  });
  assert.equal(result.status, 2);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    status: 'fail', exitCode: 2, error: { reason: 'invalid_endpoint', method: null },
  });
  assert.doesNotMatch(result.stdout, /private|secret|example/);
});
