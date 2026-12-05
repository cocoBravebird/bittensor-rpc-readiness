import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const TEST_ENDPOINT = 'wss://test.finney.opentensor.ai:443';
const TEST_GENESIS = '0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105';
const MIN_INTERVAL_MS = 1050;
const TIMEOUT_MS = 8000;
const HASH = /^0x[0-9a-f]{64}$/i;
const BLOCK_NUMBER = /^0x[0-9a-f]{1,16}$/i;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

class Failure extends Error {
  constructor(reason, exitCode = 1) {
    super(reason);
    this.exitCode = exitCode;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isHash = value => typeof value === 'string' && HASH.test(value);
const isSpecVersion = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export function parseArgs(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!['--endpoint', '--expect-genesis', '--expect-spec'].includes(flag)
        || values.has(flag) || !value || value.startsWith('--')) {
      throw new Failure('invalid_arguments', 2);
    }
    values.set(flag, value);
  }

  let endpoint;
  try {
    endpoint = new URL(values.get('--endpoint') ?? TEST_ENDPOINT);
  } catch {
    throw new Failure('invalid_endpoint', 2);
  }
  if ((endpoint.protocol !== 'wss:' && !(endpoint.protocol === 'ws:' && LOOPBACK.has(endpoint.hostname)))
      || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Failure('invalid_endpoint', 2);
  }

  const genesis = values.get('--expect-genesis') ?? TEST_GENESIS;
  if (!isHash(genesis)) throw new Failure('invalid_expected_genesis', 2);
  const spec = values.get('--expect-spec');
  if (spec !== undefined && (!/^\d{1,10}$/.test(spec) || !isSpecVersion(Number(spec)))) {
    throw new Failure('invalid_expected_spec', 2);
  }
  return { endpoint, genesis: genesis.toLowerCase(), spec: spec === undefined ? null : Number(spec) };
}

function waitFor(socket, type, timeoutMs, start = () => {}) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { once: true, signal: listeners.signal };
    const finish = (failure, event) => {
      clearTimeout(timer);
      listeners.abort();
      if (failure) reject(new Failure(failure));
      else resolve(event);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    socket.addEventListener(type, event => finish(null, event), options);
    socket.addEventListener('error', () => finish('transport_error'), options);
    socket.addEventListener('close', () => finish('connection_closed'), options);
    try {
      start();
    } catch {
      finish('transport_error');
    }
  });
}

function readReply(event, id) {
  let body;
  try {
    if (typeof event.data !== 'string') throw new Error();
    body = JSON.parse(event.data);
  } catch {
    throw new Failure('invalid_json');
  }
  if (!isObject(body) || body.jsonrpc !== '2.0') throw new Failure('invalid_envelope');
  if (body.id !== id) throw new Failure('id_mismatch');
  const hasResult = Object.hasOwn(body, 'result');
  const hasError = Object.hasOwn(body, 'error');
  if (hasResult === hasError) throw new Failure('invalid_envelope');
  if (hasError) {
    if (!isObject(body.error) || !Number.isInteger(body.error.code) || typeof body.error.message !== 'string') {
      throw new Failure('invalid_envelope');
    }
    throw new Failure('rpc_error');
  }
  return body.result;
}

function displayChain(label, endpoint) {
  if (typeof label !== 'string' || !label.trim()) throw new Failure('invalid_result');
  if (!/^[\p{L}\p{N} ._()-]{1,80}$/u.test(label)) return '[redacted]';
  const route = endpoint.pathname.split('/').filter(Boolean).map(part => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  const values = [...route, ...endpoint.searchParams.values()];
  return values.some(value => value && label.includes(value)) ? '[redacted]' : label;
}

export async function probe(options, {
  WebSocketImpl = globalThis.WebSocket,
  now = () => performance.now(),
  pause = sleep,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const report = {
    status: 'fail',
    endpointOrigin: options.endpoint.origin,
    chain: null,
    genesis: { expected: options.genesis, observed: null },
    finalized: null,
    runtime: { expectedSpecVersion: options.spec, specVersion: null },
  };
  let socket;
  let method = null;
  let id = 0;
  let lastSent = -Infinity;

  const call = async (name, params = []) => {
    method = name;
    let remaining;
    while ((remaining = MIN_INTERVAL_MS - (now() - lastSent)) > 0) {
      await pause(Math.ceil(remaining));
    }
    if (socket.readyState !== 1) throw new Failure('connection_closed');
    const requestId = ++id;
    const reply = await waitFor(socket, 'message', timeoutMs, () => {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: requestId, method: name, params }));
      lastSent = now();
    });
    return readReply(reply, requestId);
  };

  try {
    if (typeof WebSocketImpl !== 'function') throw new Failure('websocket_unavailable');
    try {
      socket = new WebSocketImpl(options.endpoint.href);
    } catch {
      throw new Failure('transport_error');
    }
    await waitFor(socket, 'open', timeoutMs);

    const genesis = await call('chain_getBlockHash', [0]);
    if (!isHash(genesis)) throw new Failure('invalid_result');
    report.genesis.observed = genesis.toLowerCase();
    if (report.genesis.observed !== options.genesis) throw new Failure('genesis_mismatch', 3);

    report.chain = displayChain(await call('system_chain'), options.endpoint);
    const anchor = await call('chain_getFinalizedHead');
    if (!isHash(anchor)) throw new Failure('invalid_result');
    report.finalized = { hash: anchor };

    const header = await call('chain_getHeader', [anchor]);
    if (!isObject(header) || typeof header.number !== 'string' || !BLOCK_NUMBER.test(header.number)
        || !isHash(header.parentHash) || !isHash(header.stateRoot) || !isHash(header.extrinsicsRoot)) {
      throw new Failure('invalid_result');
    }
    const height = BigInt(header.number);
    report.finalized.height = String(height);
    report.finalized.numberHex = '0x' + height.toString(16);

    const runtime = await call('state_getRuntimeVersion', [anchor]);
    if (!isObject(runtime) || !isSpecVersion(runtime.specVersion)) throw new Failure('invalid_result');
    report.runtime.specVersion = runtime.specVersion;
    if (options.spec !== null && runtime.specVersion !== options.spec) throw new Failure('spec_mismatch', 4);
    report.status = 'pass';
    return { ...report, exitCode: 0 };
  } catch (error) {
    return {
      ...report,
      exitCode: error instanceof Failure ? error.exitCode : 1,
      error: { reason: error instanceof Failure ? error.message : 'probe_error', method },
    };
  } finally {
    try {
      socket?.close();
    } catch {
      // The report already records the result of the probe.
    }
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write('Usage: node probe.mjs [--endpoint URL] [--expect-genesis HASH] [--expect-spec INTEGER]\n');
    return;
  }
  let report;
  try {
    report = await probe(parseArgs(args));
  } catch (error) {
    report = { status: 'fail', exitCode: error instanceof Failure ? error.exitCode : 1,
      error: { reason: error instanceof Failure ? error.message : 'probe_error', method: null } };
  }
  // Exit after flushing the report even if a peer stalls the closing handshake.
  process.stdout.write(JSON.stringify(report) + '\n', () => process.exit(report.exitCode));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
