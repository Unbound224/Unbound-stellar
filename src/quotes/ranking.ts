import { formatAmount } from '../amount.js';
import type { PathCandidate } from '../ports.js';
import { assetKey, type AssetRef } from '../types/index.js';

export type QuoteTiebreak = 'lower_fee_stroops' | 'higher_gross_output' | 'fewer_hops' | 'lexical_path' | 'identical_route';

export interface RankedRoute {
  path: AssetRef[];
  canonicalPath: string;
  destinationAmount: bigint;
  feeDestinationUnits: bigint;
  feeStroops: number;
  feeAdjustedOutput: bigint;
}

export interface RouteRankingContext {
  sourceAsset: AssetRef;
  targetAsset: AssetRef;
  sourceUnits: bigint;
  baseFeeStroops: number;
  xlmPriceInTargetUnits?: bigint;
}

export interface RouteSelection {
  winner: RankedRoute;
  ranked: RankedRoute[];
  tiebreak: QuoteTiebreak | null;
  reason: string;
}

function formatSignedAmount(units: bigint): string {
  return units < 0n ? `-${formatAmount(-units)}` : formatAmount(units);
}

function networkFeeInTargetUnits(feeStroops: number, c: PathCandidate, ctx: RouteRankingContext): bigint {
  if (feeStroops <= 0) return 0n;
  const stroops = BigInt(feeStroops);
  if (ctx.targetAsset.issuer === null) return stroops;
  if (ctx.sourceAsset.issuer === null && ctx.sourceUnits > 0n) {
    return (stroops * c.destinationAmount) / ctx.sourceUnits;
  }
  if (ctx.xlmPriceInTargetUnits !== undefined) {
    return (stroops * ctx.xlmPriceInTargetUnits) / 10_000_000n;
  }
  return 0n;
}

export function compareRankedRoutes(a: RankedRoute, b: RankedRoute): { cmp: number; tiebreak: QuoteTiebreak | null } {
  if (a.feeAdjustedOutput !== b.feeAdjustedOutput) {
    return { cmp: a.feeAdjustedOutput > b.feeAdjustedOutput ? -1 : 1, tiebreak: null };
  }
  if (a.feeStroops !== b.feeStroops) {
    return { cmp: a.feeStroops - b.feeStroops, tiebreak: 'lower_fee_stroops' };
  }
  if (a.destinationAmount !== b.destinationAmount) {
    return { cmp: a.destinationAmount > b.destinationAmount ? -1 : 1, tiebreak: 'higher_gross_output' };
  }
  if (a.path.length !== b.path.length) {
    return { cmp: a.path.length - b.path.length, tiebreak: 'fewer_hops' };
  }
  if (a.canonicalPath !== b.canonicalPath) {
    return { cmp: a.canonicalPath < b.canonicalPath ? -1 : 1, tiebreak: 'lexical_path' };
  }
  return { cmp: 0, tiebreak: 'identical_route' };
}

export function rankRoutes(candidates: PathCandidate[], ctx: RouteRankingContext): RankedRoute[] {
  return candidates
    .map((c): RankedRoute => {
      const feeStroops = c.estimatedFeeStroops ?? ctx.baseFeeStroops;
      const routeFee = c.feeDestinationUnits ?? 0n;
      const netFee = routeFee + networkFeeInTargetUnits(feeStroops, c, ctx);
      return {
        path: c.path,
        canonicalPath: c.path.map(assetKey).join('>'),
        destinationAmount: c.destinationAmount,
        feeDestinationUnits: netFee,
        feeStroops,
        feeAdjustedOutput: c.destinationAmount - netFee,
      };
    })
    .sort((a, b) => compareRankedRoutes(a, b).cmp);
}

export function selectWinningRoute(candidates: PathCandidate[], ctx: RouteRankingContext): RouteSelection {
  const ranked = rankRoutes(candidates, ctx);
  const winner = ranked[0]!;
  const code = ctx.targetAsset.code;
  const winNet = formatSignedAmount(winner.feeAdjustedOutput);
  if (ranked.length === 1) {
    return { winner, ranked, tiebreak: null, reason: `only viable approved route (fee-adjusted output ${winNet} ${code}, ${winner.path.length} hops)` };
  }
  const runnerUp = ranked[1]!;
  const { tiebreak } = compareRankedRoutes(winner, runnerUp);
  if (tiebreak === null) {
    return {
      winner,
      ranked,
      tiebreak: null,
      reason: `highest fee-adjusted output (${winNet} vs ${formatSignedAmount(runnerUp.feeAdjustedOutput)} ${code} across ${ranked.length} routes)`,
    };
  }
  const detail =
    tiebreak === 'lower_fee_stroops'
      ? `${winner.feeStroops} vs ${runnerUp.feeStroops} stroops`
      : tiebreak === 'higher_gross_output'
        ? `${formatAmount(winner.destinationAmount)} vs ${formatAmount(runnerUp.destinationAmount)} ${code}`
        : tiebreak === 'fewer_hops'
          ? `${winner.path.length} vs ${runnerUp.path.length} hops`
          : tiebreak === 'lexical_path'
            ? `${winner.canonicalPath || 'direct'} before ${runnerUp.canonicalPath || 'direct'}`
            : 'duplicate candidate';
  return { winner, ranked, tiebreak, reason: `tied fee-adjusted output (${winNet} ${code}); tiebreak: ${tiebreak} (${detail})` };
}
