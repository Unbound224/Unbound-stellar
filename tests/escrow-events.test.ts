import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StrKey, xdr } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnboundStellarError } from '../src/errors.js';
import {
  createEscrowEventIndexer,
  SorobanEscrowEventSource,
  type DecodedEscrowLedgerEvent,
  type RetentionGap,
} from '../src/indexer/escrow-events.js';
import { ReconciliationEventSchema, type ReconciliationEvent } from '../src/indexer/event.js';
import { Indexer, InMemoryCursorStore, type EventSink } from '../src/indexer/indexer.js';
import { FixtureSorobanRpc } from '../src/testing/fixture-soroban-rpc.js';
import { FileCursorStore, InMemoryPendingStore } from '../src/worker/pending-store.js';
import { HashWatcher } from '../src/worker/watcher.js';
import { ChainWorker } from '../src/worker/worker.js';

const deployed = JSON.parse(readFileSync(new URL('../contracts/deployments/testnet.json', import.meta.url), 'utf8')) as {
  contractId: string;
};

const golden = JSON.parse(readFileSync(new URL('../fixtures/soroban/redemption-escrow.v1.json', import.meta.url), 'utf8')) as {
  contractId: string;
  consumer: string;
  issuer: string;
  token: string;
  redemptionId: string;
  redemptionKeyHex: string;
  deadline: number;
  events: Record<'opened' | 'confirmed' | 'rejected' | 'expired', string>;
};

const DEPLOYED_ESCROW = deployed.contractId;

function retargetEvent(hexXdr: string, contractId: string): xdr.ContractEvent {
  const ev = xdr.ContractEvent.fromXdr(hexXdr, 'hex');
  return new xdr.ContractEvent({
    ext: ev.ext,
    contractId: xdr.ContractId.fromXdr(StrKey.decodeContract(contractId)),
    type: ev.type,
    body: ev.body,
  });
}

const txHash = (n: number) => n.toString(16).padStart(64, '0');

class CollectSink implements EventSink {
  readonly events: ReconciliationEvent[] = [];
  failNext = false;
  async publish(batch: ReconciliationEvent[]): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('sink unavailable');
    }
    this.events.push(...batch);
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const makeTmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'unbound-escrow-events-'));
  tempDirs.push(d);
  return d;
};

describe('SorobanEscrowEventSource + Indexer (FixtureSorobanRpc)', () => {
  it('decodes all four escrow lifecycle events for the deployed Testnet escrow into schema-valid reconciliation events', async () => {
    expect(DEPLOYED_ESCROW).toBe('CC4ETHM44IUJ4GDRT57VH4OSNEMPEGUKQHQJCUQDIU2LKIAKZYIYOP6C');
    const rpc = new FixtureSorobanRpc();
    rpc.oldestLedger = 100;
    rpc.latestLedger = 110;
    rpc.pushContractEvent({ ledger: 101, txHash: txHash(1), event: retargetEvent(golden.events.opened, DEPLOYED_ESCROW) });
    rpc.pushContractEvent({ ledger: 102, txHash: txHash(2), event: retargetEvent(golden.events.confirmed, DEPLOYED_ESCROW) });
    rpc.pushContractEvent({ ledger: 103, txHash: txHash(3), event: retargetEvent(golden.events.rejected, DEPLOYED_ESCROW) });
    rpc.pushContractEvent({ ledger: 104, txHash: txHash(4), event: retargetEvent(golden.events.expired, DEPLOYED_ESCROW) });

    const decoded: DecodedEscrowLedgerEvent[] = [];
    const sink = new CollectSink();
    const source = new SorobanEscrowEventSource({
      rpc,
      contractId: DEPLOYED_ESCROW,
      startLedger: 100,
      onDecoded: (d) => decoded.push(d),
    });
    const indexer = new Indexer(source, new InMemoryCursorStore(), sink, { batchSize: 10 });
    const res = await indexer.pollOnce();

    expect(res.published).toBe(4);
    expect(decoded.map((d) => d.event.kind)).toEqual(['OPENED', 'CONFIRMED', 'REJECTED', 'EXPIRED']);
    expect(decoded[0]?.event).toMatchObject({
      kind: 'OPENED',
      contractId: DEPLOYED_ESCROW,
      redemptionKeyHex: golden.redemptionKeyHex,
      consumer: golden.consumer,
      issuer: golden.issuer,
      token: golden.token,
      amount: 800_000_000n,
      deadline: golden.deadline,
    });
    for (const [idx, ev] of sink.events.entries()) {
      expect(ReconciliationEventSchema.parse(ev)).toEqual(ev);
      expect(ev).toMatchObject({
        sourceRepo: 'unbound-stellar',
        schemaVersion: '1.0',
        network: 'TESTNET',
        status: 'CONFIRMED',
        amountOutActual: '80.0000000',
        ledger: 101 + idx,
        entityRef: { type: 'transaction', ref: txHash(idx + 1) },
      });
    }
  });

  it('ignores foreign contracts, non-lifecycle events, and reverted calls, and fails closed on malformed lifecycle payloads', async () => {
    const rpc = new FixtureSorobanRpc();
    rpc.oldestLedger = 1;
    rpc.latestLedger = 20;
    const otherContract = 'CA6LKTSR5SVSQ2RV5LRXEZIIGV7MLJSJ5LVP3ROH27HDKPE4VXUEGANI';
    rpc.pushContractEvent({ ledger: 10, txHash: txHash(10), event: retargetEvent(golden.events.opened, otherContract) });
    const paused = new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: xdr.ContractId.fromXdr(StrKey.decodeContract(DEPLOYED_ESCROW)),
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol('paused_changed')], data: xdr.ScVal.scvVoid() })),
    });
    rpc.pushContractEvent({ ledger: 11, txHash: txHash(11), event: paused });
    rpc.pushContractEvent({
      ledger: 12,
      txHash: txHash(12),
      event: retargetEvent(golden.events.confirmed, DEPLOYED_ESCROW),
      inSuccessfulContractCall: false,
    });
    rpc.pushContractEvent({ ledger: 13, txHash: txHash(13), event: retargetEvent(golden.events.confirmed, DEPLOYED_ESCROW) });

    const sink = new CollectSink();
    const ix = createEscrowEventIndexer({ rpc, contractId: DEPLOYED_ESCROW, startLedger: 1, cursors: new InMemoryCursorStore(), sink });
    await ix.pollOnce();
    expect(sink.events.map((e) => e.entityRef.ref)).toEqual([txHash(13)]);
  });

  it('fails closed on malformed lifecycle contract data, invalid txHash, invalid contractId, or non-Testnet RPC', async () => {
    const rpc = new FixtureSorobanRpc();
    const badLifecycle = new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: xdr.ContractId.fromXdr(StrKey.decodeContract(DEPLOYED_ESCROW)),
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol('return_confirmed'), xdr.ScVal.scvU32(9)], data: xdr.ScVal.scvVoid() }),
      ),
    });
    rpc.pushContractEvent({ ledger: 5, txHash: txHash(5), event: badLifecycle });
    const ix = createEscrowEventIndexer({ rpc, contractId: DEPLOYED_ESCROW, startLedger: 1, cursors: new InMemoryCursorStore(), sink: new CollectSink() });
    await expect(ix.pollOnce()).rejects.toThrowError(UnboundStellarError);

    const rpcBadHash = new FixtureSorobanRpc();
    rpcBadHash.pushContractEvent({ ledger: 5, txHash: 'not-a-64-hex-hash', event: retargetEvent(golden.events.opened, DEPLOYED_ESCROW) });
    const ixBadHash = createEscrowEventIndexer({
      rpc: rpcBadHash,
      contractId: DEPLOYED_ESCROW,
      startLedger: 1,
      cursors: new InMemoryCursorStore(),
      sink: new CollectSink(),
    });
    await expect(ixBadHash.pollOnce()).rejects.toMatchObject({ code: 'ESCROW_INVALID' });

    expect(() => new SorobanEscrowEventSource({ rpc, contractId: golden.issuer })).toThrow(/C\.\.\. strkey/);
    const mainnetRpc = new FixtureSorobanRpc();
    mainnetRpc.networkPassphrase = 'Public Global Stellar Network ; September 2015';
    expect(() => new SorobanEscrowEventSource({ rpc: mainnetRpc, contractId: DEPLOYED_ESCROW })).toThrow(/unrecognized network/);
  });

  it('persists the cursor across restarts, rolls back on sink failure, and never emits an event twice', async () => {
    const dir = makeTmpDir();
    const cursorFile = join(dir, 'escrow-cursor.json');
    const rpc = new FixtureSorobanRpc();
    rpc.oldestLedger = 100;
    rpc.latestLedger = 105;
    rpc.pushContractEvent({ ledger: 101, txHash: txHash(21), event: retargetEvent(golden.events.opened, DEPLOYED_ESCROW) });
    rpc.pushContractEvent({ ledger: 102, txHash: txHash(22), event: retargetEvent(golden.events.confirmed, DEPLOYED_ESCROW) });
    rpc.pushContractEvent({ ledger: 103, txHash: txHash(23), event: retargetEvent(golden.events.rejected, DEPLOYED_ESCROW) });

    const sink = new CollectSink();
    const first = createEscrowEventIndexer({
      rpc,
      contractId: DEPLOYED_ESCROW,
      startLedger: 100,
      cursors: new FileCursorStore(cursorFile),
      sink,
      indexer: { batchSize: 2 },
    });
    const p1 = await first.pollOnce();
    expect(p1.published).toBe(2);

    // Simulate a sink outage right before restart: cursor on disk must NOT advance past item 2.
    sink.failNext = true;
    await expect(first.pollOnce()).rejects.toThrow('sink unavailable');

    // Restart with a brand-new Indexer and SorobanEscrowEventSource reading the persisted cursor file.
    rpc.pushContractEvent({ ledger: 106, txHash: txHash(24), event: retargetEvent(golden.events.expired, DEPLOYED_ESCROW) });
    const restarted = createEscrowEventIndexer({
      rpc,
      contractId: DEPLOYED_ESCROW,
      cursors: new FileCursorStore(cursorFile),
      sink,
      indexer: { batchSize: 10 },
    });
    const p2 = await restarted.pollOnce();
    expect(p2.published).toBe(2);
    expect(sink.events.map((e) => e.entityRef.ref)).toEqual([txHash(21), txHash(22), txHash(23), txHash(24)]);

    // Subsequent poll with no new events emits nothing.
    expect((await restarted.pollOnce()).published).toBe(0);
    expect(sink.events).toHaveLength(4);
  });

  it('collapses duplicate RPC event deliveries and duplicate transaction observations', async () => {
    const rpc = new FixtureSorobanRpc();
    rpc.oldestLedger = 1;
    rpc.latestLedger = 10;
    const opened = retargetEvent(golden.events.opened, DEPLOYED_ESCROW);
    rpc.pushContractEvent({ id: '0000000005-0000000001', ledger: 5, txHash: txHash(31), event: opened });
    rpc.pushContractEvent({ id: '0000000005-0000000001', ledger: 5, txHash: txHash(31), event: opened });
    rpc.pushContractEvent({ id: '0000000006-0000000002', ledger: 6, txHash: txHash(31), event: opened });

    const sink = new CollectSink();
    const ix = createEscrowEventIndexer({ rpc, contractId: DEPLOYED_ESCROW, startLedger: 1, cursors: new InMemoryCursorStore(), sink });
    const r = await ix.pollOnce();
    expect(r.published).toBe(1);
    expect(r.duplicatesSkipped).toBe(1);
    expect(sink.events).toHaveLength(1);
  });

  it('reports retention window gaps instead of silently skipping, and resumes from latestLedger', async () => {
    const rpc = new FixtureSorobanRpc();
    rpc.oldestLedger = 100;
    rpc.latestLedger = 105;
    rpc.pushContractEvent({ ledger: 102, txHash: txHash(41), event: retargetEvent(golden.events.opened, DEPLOYED_ESCROW) });

    const gaps: RetentionGap[] = [];
    const sink = new CollectSink();
    const cursors = new InMemoryCursorStore();
    const source = new SorobanEscrowEventSource({
      rpc,
      contractId: DEPLOYED_ESCROW,
      startLedger: 100,
      now: () => 1_766_707_200_000,
      onRetentionGap: (g) => gaps.push(g),
    });
    const ix = new Indexer(source, cursors, sink);
    await ix.pollOnce();
    const staleCursor = await cursors.get();
    expect(sink.events).toHaveLength(1);

    // Advance the RPC retention window far ahead of staleCursor and place a new event at latestLedger.
    rpc.oldestLedger = 500;
    rpc.latestLedger = 800;
    rpc.pushContractEvent({ ledger: 800, txHash: txHash(42), event: retargetEvent(golden.events.confirmed, DEPLOYED_ESCROW) });

    const res = await ix.pollOnce();
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      staleCursor,
      oldestLedger: 500,
      resumedFromLedger: 800,
      detectedAt: '2025-12-26T00:00:00.000Z',
    });
    expect(source.gaps).toHaveLength(1);
    expect(res.published).toBe(1);
    expect(sink.events.map((e) => e.entityRef.ref)).toEqual([txHash(41), txHash(42)]);

    // Default warning logger also reports gaps when no custom callback is passed, and non-retention errors still throw.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultGapIx = createEscrowEventIndexer({ rpc, contractId: DEPLOYED_ESCROW, startLedger: 50, cursors: new InMemoryCursorStore(), sink: new CollectSink() });
    await defaultGapIx.pollOnce();
    expect(warnSpy).toHaveBeenCalledOnce();

    rpc.getEvents = async () => {
      throw new Error('503 Service Unavailable');
    };
    await expect(ix.pollOnce()).rejects.toThrow('503 Service Unavailable');
  });

  it('plugs into ChainWorker alongside HashWatcher', async () => {
    const rpc = new FixtureSorobanRpc();
    rpc.oldestLedger = 1;
    rpc.latestLedger = 10;
    rpc.pushContractEvent({ ledger: 10, txHash: txHash(51), event: retargetEvent(golden.events.confirmed, DEPLOYED_ESCROW) });
    const sink = new CollectSink();
    const escrowIndexer = createEscrowEventIndexer({ rpc, contractId: DEPLOYED_ESCROW, startLedger: 1, cursors: new InMemoryCursorStore(), sink });
    const watcher = new HashWatcher({ lookup: { getTransaction: async () => null }, pending: new InMemoryPendingStore(), sink });
    const worker = new ChainWorker({ watcher, escrowIndexer });
    await worker.runOnce();
    expect(worker.metrics.indexerPublished).toBe(1);
    expect(sink.events[0]?.entityRef.ref).toBe(txHash(51));
  });
});
