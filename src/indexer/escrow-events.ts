import { StrKey, xdr } from '@stellar/stellar-sdk';
import { UnboundStellarError } from '../errors.js';
import { assertTestnet } from '../ledger/tx.js';
import type { LedgerEventPage, LedgerEventSource, TxRecord } from '../ports.js';
import {
  decodeEscrowEvent,
  type EscrowEvent,
  type GetSorobanEventsResponse,
  type RawSorobanContractEvent,
  type SorobanEventsRpcPort,
} from '../soroban/escrow.js';
import { Indexer, type CursorStore, type EventSink, type IndexerOptions } from './indexer.js';

export interface RetentionGap {
  staleCursor: string;
  oldestLedger: number;
  resumedFromLedger: number;
  detectedAt: string;
  reason: string;
}

export interface DecodedEscrowLedgerEvent {
  id: string;
  txHash: string;
  ledger: number;
  observedAt: string;
  event: EscrowEvent;
}

export interface SorobanEscrowEventSourceOptions {
  rpc: SorobanEventsRpcPort;
  contractId: string;
  /** Initial ledger used when the persisted cursor is unset ('0' or ''); defaults to RPC latestLedger. */
  startLedger?: number;
  now?: () => number;
  onDecoded?: (ev: DecodedEscrowLedgerEvent) => void;
  /** Called whenever the stored cursor or startLedger falls behind RPC retention; defaults to console.warn. */
  onRetentionGap?: (gap: RetentionGap) => void;
}

function toContractEventXdr(raw: RawSorobanContractEvent): xdr.ContractEvent {
  if (!StrKey.isValidContract(raw.contractId)) {
    throw new UnboundStellarError('ESCROW_INVALID', 'malformed contractId in Soroban RPC event');
  }
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: xdr.ContractId.fromXdr(StrKey.decodeContract(raw.contractId)),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: raw.topics, data: raw.value })),
  });
}

function parseRetentionRange(err: unknown): { oldestLedger?: number; latestLedger?: number; message: string } | null {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof (err as { message?: unknown } | null)?.message === 'string'
          ? (err as { message: string }).message
          : '';
  const range = /within the ledger range:\s*(\d+)\s*-\s*(\d+)/i.exec(msg);
  if (range) return { oldestLedger: Number(range[1]), latestLedger: Number(range[2]), message: msg };
  if (/\b(oldest\s*ledger|before\s+oldest|retention|cursor\s+is\s+too\s+old|out\s+of\s+retention)\b/i.test(msg)) {
    return { message: msg };
  }
  return null;
}
/**
 * Cursor-addressed Soroban RPC `getEvents` source for the redemption-return escrow contract.
 * Plugs directly into `Indexer` to emit versioned `ReconciliationEvent` records while handling
 * Soroban RPC retention window expiry by logging/reporting the gap and resuming at `latestLedger`.
 */
export class SorobanEscrowEventSource implements LedgerEventSource {
  readonly networkPassphrase: string;
  readonly contractId: string;
  readonly gaps: RetentionGap[] = [];
  private readonly reportGap: (gap: RetentionGap) => void;

  constructor(private readonly opts: SorobanEscrowEventSourceOptions) {
    assertTestnet(opts.rpc.networkPassphrase);
    if (!StrKey.isValidContract(opts.contractId)) {
      throw new UnboundStellarError('ESCROW_INVALID', 'escrow contract id must be a C... strkey');
    }
    this.networkPassphrase = opts.rpc.networkPassphrase;
    this.contractId = opts.contractId;
    this.reportGap =
      opts.onRetentionGap ??
      ((g) =>
        console.warn(
          `[unbound-stellar] escrow event cursor ${g.staleCursor} fell behind RPC retention (oldest=${g.oldestLedger}); resuming from ledger ${g.resumedFromLedger}`,
        ));
  }

  async fetch(cursor: string, limit: number): Promise<LedgerEventPage> {
    const res = await this.loadPage(cursor, limit);
    const events: TxRecord[] = [];
    const pageEventIds = new Set<string>();
    for (const raw of res.events) {
      if (raw.id === cursor || pageEventIds.has(raw.id)) continue;
      pageEventIds.add(raw.id);
      if (raw.inSuccessfulContractCall === false) continue;
      const decoded = decodeEscrowEvent(toContractEventXdr(raw), this.contractId);
      if (!decoded) continue;
      const txHash = raw.txHash.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(txHash)) {
        throw new UnboundStellarError('ESCROW_INVALID', 'malformed txHash in Soroban RPC event');
      }
      const observedDate = new Date(raw.ledgerClosedAt);
      if (Number.isNaN(observedDate.getTime())) {
        throw new UnboundStellarError('ESCROW_INVALID', 'malformed ledgerClosedAt in Soroban RPC event');
      }
      const observedAt = observedDate.toISOString();
      this.opts.onDecoded?.({ id: raw.id, txHash, ledger: raw.ledger, observedAt, event: decoded });
      events.push({
        hash: txHash,
        ledger: raw.ledger,
        successful: true,
        pagingToken: raw.id,
        observedAt,
        amountOutActual: decoded.amount,
      });
    }
    const nextCursor = res.cursor || res.events.at(-1)?.id || cursor;
    return { events, nextCursor };
  }

  private async loadPage(cursor: string, limit: number): Promise<GetSorobanEventsResponse> {
    if (cursor === '0' || cursor === '') {
      const startLedger = this.opts.startLedger ?? (await this.opts.rpc.getLatestLedger()).sequence;
      return this.loadFromLedger(cursor, startLedger, limit);
    }
    const ledgerMatch = /^ledger:(\d+)$/.exec(cursor);
    if (ledgerMatch) {
      return this.loadFromLedger(cursor, Number(ledgerMatch[1]), limit);
    }
    try {
      return await this.opts.rpc.getEvents({ contractId: this.contractId, cursor, limit });
    } catch (err) {
      const retention = parseRetentionRange(err);
      if (!retention) throw err;
      return this.recoverFromRetentionGap(cursor, retention, limit);
    }
  }

  private async loadFromLedger(staleCursor: string, startLedger: number, limit: number): Promise<GetSorobanEventsResponse> {
    try {
      return await this.opts.rpc.getEvents({ contractId: this.contractId, startLedger, limit });
    } catch (err) {
      const retention = parseRetentionRange(err);
      if (!retention || (retention.oldestLedger !== undefined && startLedger >= retention.oldestLedger)) throw err;
      return this.recoverFromRetentionGap(staleCursor === '0' || staleCursor === '' ? `ledger:${startLedger}` : staleCursor, retention, limit);
    }
  }

  private async recoverFromRetentionGap(
    staleCursor: string,
    retention: { oldestLedger?: number; latestLedger?: number; message: string },
    limit: number,
  ): Promise<GetSorobanEventsResponse> {
    const resumedFromLedger = retention.latestLedger ?? (await this.opts.rpc.getLatestLedger()).sequence;
    const oldestLedger = retention.oldestLedger ?? resumedFromLedger;
    const gap: RetentionGap = {
      staleCursor,
      oldestLedger,
      resumedFromLedger,
      detectedAt: new Date((this.opts.now ?? Date.now)()).toISOString(),
      reason: retention.message,
    };
    this.gaps.push(gap);
    this.reportGap(gap);
    return this.opts.rpc.getEvents({ contractId: this.contractId, startLedger: resumedFromLedger, limit });
  }
}

export interface CreateEscrowEventIndexerOptions extends SorobanEscrowEventSourceOptions {
  cursors: CursorStore;
  sink: EventSink;
  indexer?: IndexerOptions;
}

export function createEscrowEventIndexer(opts: CreateEscrowEventIndexerOptions): Indexer {
  return new Indexer(new SorobanEscrowEventSource(opts), opts.cursors, opts.sink, opts.indexer);
}
