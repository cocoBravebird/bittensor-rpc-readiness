# Bittensor RPC Readiness

Bittensor RPC Readiness gives CI one command to check a Bittensor RPC against an expected genesis hash and, optionally, an expected runtime spec version. It selects one finalized block hash and uses that hash for both the header and runtime version reads. The JSON report carries the chain identity and block anchor, and a failed check exits nonzero.

## Run

Requires Node.js 22 or later with its built-in WebSocket. No install step.

Start with a read-only check. This verifies the network and reports the runtime version at a finalized block. It works without a version pin.

```sh
node probe.mjs
```

The default is official Test Finney and the testnet genesis shown above. Set `--expect-genesis` explicitly when targeting a different network. Finney mainnet genesis is `0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03`. The probe accepts `wss://` and permits plain `ws://` for `localhost`, `127.0.0.1` and `[::1]`. URL user information and fragments are rejected. The report prints only the endpoint origin, with no path, query, or raw RPC error text.

## Reproduce the version check

The [demo](./demo-captioned.mp4) shows Test Finney on December 4, 2026, when block 8,587,444 (`0x8308b4`, hash `0xc15e65e73d71904d9206c7b14735151abec03aba9cb034ced769518e293a290f`) reported spec 498. On December 12 the same network reported 502. These two separate runs show how CI caught the change.

| Command | Finalized block | Observed spec | Exit |
| --- | ---: | ---: | --- |
| `node probe.mjs --expect-spec 498` | 8,641,979 | 502 | 4 (spec_mismatch) |
| `node probe.mjs --expect-spec 502` | 8,641,980 | 502 | 0 (pass) |

Each invocation selects a fresh finalized head. If the runtime has changed again, both historical pins may fail. For a deployment, set `EXPECTED_SPEC` to the version your team has tested and approved. Investigate mismatches before changing that value.

```sh
node probe.mjs --expect-spec "${EXPECTED_SPEC:?Set the approved runtime version}"
```

## What CI checks

1. Compare `chain_getBlockHash [0]` to the pinned genesis. Stop before any further reads if it differs.
2. Read `system_chain` for display. Testnet returned the generic label `Bittensor` in the historical observation.
3. Get the finalized head via `chain_getFinalizedHead`. Pass that exact hash to both `chain_getHeader` and `state_getRuntimeVersion`.

The genesis constants correspond to the pinned [Subtensor source](https://github.com/RaoFoundation/subtensor/blob/24df82f16984c684f0380344c27c3715995cb1dd/node/src/service/grandpa_warp_sync.rs). The client sends these five read methods only, at least 1,050 ms apart, and gives connection opening and each request an eight-second timeout. It requires text JSON-RPC 2.0 responses with the exact numeric request ID. Block height is a decimal string in the JSON report so 64-bit integers preserve precision.

| Exit | Meaning |
| --- | --- |
| 0 | Genesis and anchored reads passed, including the optional spec match if requested |
| 1 | Transport, timeout, JSON-RPC, or result validation failure |
| 2 | Invalid arguments, endpoint, or expectation |
| 3 | Genesis mismatch |
| 4 | Runtime spec version mismatch |

## Trust and interpretation

The check trusts the selected RPC to serve the requested chain state and accurately report finality, headers and runtime metadata. Matching genesis detects accidental network selection. A single RPC can still lie about the reported state, so the probe provides no independent finality or state proof and makes no freshness claim. The spec version returned by `state_getRuntimeVersion` is for the runtime at the **post-state** of the queried block. Around an upgrade it may differ from the runtime that executed that block.

## Offline verification

```sh
node --test probe.test.mjs
```

Tests inject a WebSocket stand-in. They cover exact hash pinning, a same-label chain with the wrong genesis, missing fields, malformed replies, timeouts, spec mismatch, endpoint redaction, and the CLI argument failure exit. The pacing test uses the real monotonic clock and timers without opening a socket.

## Developer Tools & Infrastructure

The [Bittensor Global Hackathon](https://www.hackquest.io/hackathons/2026-Bittensor-Global-Hackathon) candidate targets deployment and integration checks. The official Python SDK already offers finalized snapshots and an internal runtime cache. This tool gives CI a small shell-level gate that pins the expected network and runtime, fails the job on disagreement, and carries the exact block anchor into the build log for review.

The [45-second demo](./demo-captioned.mp4) shows the matching Test Finney check and the wrong-genesis rejection. The public copy has no audio track.

Two measurable goals for the prototype

1. With matching genesis and spec expectations, exit 0 and report the finalized hash and the observed post-state spec version. The header and runtime requests must use the same hash.
2. With a mismatched expected genesis, exit 3 after the first RPC request. The report must contain `genesis_mismatch` and leave the finalized block and runtime result unset.

Both goals are covered by the offline tests. The recorded verification uses two runs against the same Test Finney endpoint. The failure run deliberately expects the mainnet genesis.

## Go-to-market strategy

Start with Bittensor subnet teams that maintain release CI and teams integrating Bittensor RPCs into their applications or infrastructure. Invite volunteers to run the existing `node probe.mjs` command with their expected genesis and runtime spec version before a deployment or an endpoint change. Use the read-only check as a CI gate and retain its JSON report with the build artifacts so reviewers can see the finalized block and observed version.

For the pilot, compare the probe with each team's current preflight on the same known-good configuration, deliberate wrong-network case, and runtime-version mismatch. Record which failures each check catches before deployment and the elapsed time to a decision. The prototype has offline test coverage for both mismatches. Team adoption, results in their CI, and any time savings remain to be measured.
