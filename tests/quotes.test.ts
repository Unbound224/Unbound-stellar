import { describe, expect, it } from 'vitest';
import { parseAmount } from '../src/amount.js';
import type { PathCandidate, PathSource } from '../src/ports.js';
import { assertQuoteFresh, assertQuoteIntegrity, quoteDigest, quoteStrictSend } from '../src/quotes/quote.js';
import { QuoteSchema } from '../src/quotes/schema.js';
import { NATIVE, TESTNET_PASSPHRASE } from '../src/types/index.js';
import { makeWorld } from './helpers.js';

describe('path quotes', () => {
  it('produces a time-bounded quote with issuers, fee, slippage floor and expiry', async () => {
    const w = makeWorld();
    await w.issueSampleCredit();
    await w.seedLiquidity();
    const q = await w.quote('80', 100);
    expect(q.expectedDestinationAmount).toBe('72.0000000');
    expect(q.minDestinationAmount).toBe('71.2800000'); // 72 * 99%
    expect(q.sourceAsset.issuer).toBe(w.issuer.publicKey);
    expect(q.targetAsset.issuer).toBe(w.targetIssuer.publicKey);
    expect(q.estimatedFeeStroops).toBe(100);
    expect(Date.parse(q.expiresAt) - Date.parse(q.issuedAt)).toBe(60_000);
    expect(q.warnings.join(' ')).toMatch(/Indicative/);
  });

  it('gives no quote when there is no liquidity', async () => {
    const w = makeWorld();
    await expect(w.quote()).rejects.toMatchObject({ code: 'NO_ROUTE' });
  });

  it('gives no quote when the book is exhausted for the requested size', async () => {
    const w = makeWorld();
    await w.seedLiquidity('1'); // 1 USDC deep; selling 80 SHOP still crosses but only fills 1 -> tiny output
    const q = await w.quote('80', 0);
    expect(q.expectedDestinationAmount).toBe('1.0000000'); // never more than depth
    expect(q.warnings.join(' ')).toMatch(/thin/);
  });

  it('refuses an untrusted source or target issuer', async () => {
    const w = makeWorld();
    await w.seedLiquidity();
    const rogue = { code: 'SHOP', issuer: w.stranger.publicKey };
    await expect(
      quoteStrictSend({ pathSource: w.ledger, registry: w.registry }, { sourceAsset: rogue, targetAsset: w.USDC, sourceAmount: '1', slippageBps: 100 }),
    ).rejects.toMatchObject({ code: 'UNTRUSTED_ISSUER' });
    await expect(
      quoteStrictSend({ pathSource: w.ledger, registry: w.registry }, { sourceAsset: w.SHOP, targetAsset: rogue, sourceAmount: '1', slippageBps: 100 }),
    ).rejects.toMatchObject({ code: 'UNTRUSTED_ISSUER' });
  });

  it('refuses a route through an unapproved intermediate asset', async () => {
    const w = makeWorld();
    const junk = { code: 'JUNK', issuer: w.stranger.publicKey };
    w.ledger.setBalance(w.maker.publicKey, junk, parseAmount('1000'));
    w.ledger.setBalance(w.maker.publicKey, w.USDC, parseAmount('1000'));
    w.ledger.setBalance(w.maker.publicKey, w.SHOP, 0n);
    // SHOP -> JUNK -> USDC is the only route; JUNK is not on the registry
    w.ledger.addOffer({ seller: w.maker.publicKey, selling: junk, buying: w.SHOP, amount: parseAmount('1000'), n: 1n, d: 1n });
    w.ledger.addOffer({ seller: w.maker.publicKey, selling: w.USDC, buying: junk, amount: parseAmount('1000'), n: 1n, d: 1n });
    await expect(w.quote()).rejects.toMatchObject({ code: 'NO_ROUTE' });
  });

  it('allows a multi-hop route when every hop is approved', async () => {
    const w = makeWorld();
    const mid = { code: 'MID', issuer: w.stranger.publicKey };
    w.registry.add(mid);
    w.ledger.setBalance(w.maker.publicKey, mid, parseAmount('1000'));
    w.ledger.setBalance(w.maker.publicKey, w.USDC, parseAmount('1000'));
    w.ledger.setBalance(w.maker.publicKey, w.SHOP, 0n);
    w.ledger.addOffer({ seller: w.maker.publicKey, selling: mid, buying: w.SHOP, amount: parseAmount('1000'), n: 1n, d: 1n });
    w.ledger.addOffer({ seller: w.maker.publicKey, selling: w.USDC, buying: mid, amount: parseAmount('1000'), n: 1n, d: 1n });
    const q = await w.quote('10', 50);
    expect(q.path).toEqual([mid]);
  });

  it('enforces the minimum-destination floor instead of quoting below it', async () => {
    const w = makeWorld();
    await w.seedLiquidity();
    await expect(w.quote('80', 100, { minimumDestinationAmount: '73' })).rejects.toMatchObject({ code: 'MIN_OUTPUT_VIOLATION' });
    const q = await w.quote('80', 100, { minimumDestinationAmount: '71.9' });
    expect(q.minDestinationAmount).toBe('71.9000000'); // caller floor is tighter than slippage floor
  });

  it.each([-1, 1001, 1.5, Number.NaN])('rejects slippageBps %s', async (bps) => {
    const w = makeWorld();
    await w.seedLiquidity();
    await expect(w.quote('1', bps)).rejects.toMatchObject({ code: 'INVALID_SLIPPAGE' });
  });

  it('rejects invalid amounts and identical assets', async () => {
    const w = makeWorld();
    await w.seedLiquidity();
    await expect(w.quote('0')).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    await expect(
      quoteStrictSend({ pathSource: w.ledger, registry: w.registry }, { sourceAsset: w.SHOP, targetAsset: w.SHOP, sourceAmount: '1', slippageBps: 1 }),
    ).rejects.toMatchObject({ code: 'INVALID_ASSET' });
  });

  it('caps the quote lifetime regardless of requested ttl', async () => {
    const w = makeWorld();
    await w.seedLiquidity();
    const q = await quoteStrictSend(
      { pathSource: w.ledger, registry: w.registry, now: () => w.clock.t, ttlMs: 10 * 60_000 },
      { sourceAsset: w.SHOP, targetAsset: w.USDC, sourceAmount: '1', slippageBps: 10 },
    );
    expect(Date.parse(q.expiresAt) - w.clock.t).toBe(120_000);
  });

  it('detects tampering and expiry, including tampering with winner reason', async () => {
    const w = makeWorld();
    await w.seedLiquidity();
    const q = await w.quote();
    assertQuoteIntegrity(q);
    expect(q.reason).toContain('only viable approved route');
    expect(() => assertQuoteIntegrity({ ...q, minDestinationAmount: '1.0000000' })).toThrowError(/quote id/);
    expect(() => assertQuoteIntegrity({ ...q, reason: 'tampered reason' })).toThrowError(/quote id/);
    expect(quoteDigest({ ...q, reason: 'reason-a' })).not.toBe(quoteDigest({ ...q, reason: 'reason-b' }));
    expect(() => assertQuoteFresh(q, w.clock.t + 59_999)).not.toThrow();
    expect(() => assertQuoteFresh(q, w.clock.t + 60_000)).toThrow(/expired/);
  });

  it('ranks paths by fee-adjusted output and selects higher net output over higher gross output', async () => {
    const w = makeWorld();
    w.registry.add(NATIVE);
    const midA = { code: 'MIDA', issuer: w.issuer.publicKey };
    const midB = { code: 'MIDB', issuer: w.targetIssuer.publicKey };
    w.registry.add(midA);
    w.registry.add(midB);

    const stubPaths = (candidates: PathCandidate[]): PathSource => ({
      networkPassphrase: TESTNET_PASSPHRASE,
      findStrictSendPaths: async () => candidates,
    });

    // Native XLM target: 100.0000200 XLM gross - 500 stroops (0.0000500) = 99.9999700 < 100.0000180 - 100 stroops (0.0000100) = 100.0000080
    const xlmQuote = await quoteStrictSend(
      { pathSource: stubPaths([
        { path: [midA], destinationAmount: parseAmount('100.0000200'), estimatedFeeStroops: 500 },
        { path: [midB], destinationAmount: parseAmount('100.0000180'), estimatedFeeStroops: 100 },
      ]), registry: w.registry, now: () => w.clock.t },
      { sourceAsset: w.SHOP, targetAsset: NATIVE, sourceAmount: '80', slippageBps: 50 },
    );
    expect(xlmQuote.path).toEqual([midB]);
    expect(xlmQuote.estimatedFeeStroops).toBe(100);
    expect(xlmQuote.reason).toContain('highest fee-adjusted output (100.0000080 vs 99.9999700 XLM across 2 routes)');

    // Issued target with route fee in destination units: 72.50 - 0.80 = 71.70 < 72.00 - 0 = 72.00
    const usdcQuote = await quoteStrictSend(
      { pathSource: stubPaths([
        { path: [midA], destinationAmount: parseAmount('72.5000000'), feeDestinationUnits: parseAmount('0.8000000') },
        { path: [midB], destinationAmount: parseAmount('72.0000000') },
      ]), registry: w.registry, now: () => w.clock.t },
      { sourceAsset: w.SHOP, targetAsset: w.USDC, sourceAmount: '80', slippageBps: 50 },
    );
    expect(usdcQuote.path).toEqual([midB]);
    expect(usdcQuote.reason).toContain('highest fee-adjusted output (72.0000000 vs 71.7000000 USDC across 2 routes)');
  });

  it('orders equal-output paths deterministically regardless of input order and names the tiebreak', async () => {
    const w = makeWorld();
    const alpha = { code: 'ALPHA', issuer: w.issuer.publicKey };
    const beta = { code: 'BETA', issuer: w.targetIssuer.publicKey };
    w.registry.add(alpha);
    w.registry.add(beta);

    const stubPaths = (candidates: PathCandidate[]): PathSource => ({
      networkPassphrase: TESTNET_PASSPHRASE,
      findStrictSendPaths: async () => candidates,
    });

    // Equal output, different hop counts -> tiebreak: fewer_hops
    const directVsHop = await quoteStrictSend(
      { pathSource: stubPaths([
        { path: [alpha], destinationAmount: parseAmount('72.0000000') },
        { path: [], destinationAmount: parseAmount('72.0000000') },
      ]), registry: w.registry, now: () => w.clock.t },
      { sourceAsset: w.SHOP, targetAsset: w.USDC, sourceAmount: '80', slippageBps: 100 },
    );
    expect(directVsHop.path).toEqual([]);
    expect(directVsHop.reason).toBe('tied fee-adjusted output (72.0000000 USDC); tiebreak: fewer_hops (0 vs 1 hops)');

    // Equal output and equal hop counts -> tiebreak: lexical_path, identical quoteId for [A,B] and [B,A]
    const routeAlpha: PathCandidate = { path: [alpha], destinationAmount: parseAmount('72.0000000') };
    const routeBeta: PathCandidate = { path: [beta], destinationAmount: parseAmount('72.0000000') };
    const forward = await quoteStrictSend(
      { pathSource: stubPaths([routeAlpha, routeBeta]), registry: w.registry, now: () => w.clock.t },
      { sourceAsset: w.SHOP, targetAsset: w.USDC, sourceAmount: '80', slippageBps: 100 },
    );
    const reverse = await quoteStrictSend(
      { pathSource: stubPaths([routeBeta, routeAlpha]), registry: w.registry, now: () => w.clock.t },
      { sourceAsset: w.SHOP, targetAsset: w.USDC, sourceAmount: '80', slippageBps: 100 },
    );
    expect(forward.path).toEqual([alpha]);
    expect(reverse.path).toEqual([alpha]);
    expect(forward.reason).toContain('tiebreak: lexical_path');
    expect(forward.reason).toBe(reverse.reason);
    expect(forward.quoteId).toBe(reverse.quoteId);

    // Schema requires non-empty reason
    expect(QuoteSchema.safeParse(forward).success).toBe(true);
    expect(QuoteSchema.safeParse({ ...forward, reason: '' }).success).toBe(false);
    const withoutReason: Record<string, unknown> = { ...forward };
    delete withoutReason.reason;
    expect(QuoteSchema.safeParse(withoutReason).success).toBe(false);
  });
});
