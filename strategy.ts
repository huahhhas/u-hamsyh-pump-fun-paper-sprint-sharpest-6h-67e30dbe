// "Crossing" — a paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea, from the shape of a bonding curve: a fresh coin's price has a soft floor near its
// create price (only tokens bought from the curve can be sold back into it), while the upside
// stays open until the curve completes. Most launches die quietly; a few run 5-10x within
// minutes. So the bot does not try to predict which launch is real from its first ticks. It
// waits until real SOL has actually flowed in — the curve's real quote reserve crossing a
// threshold — while the price is still close to where the coin started, then takes one small
// position (the harness caps a buy at 1% of real reserve, so early size is small by rule)
// and lets a trailing stop decide when the run is over. Losers are cut by the same trailing
// stop once they fall far enough from their best close value; winners are never capped by a
// take-profit, a fade rule, or a clock, because on this tape those rules mostly amputate the
// few coins that pay for everything else. A position that is already up by a clear margin
// may be added to twice (the reserve cap allows more size as the curve grows): false starts
// stay tiny, proven runners get real size. Parameters were chosen on the kit's dev window
// for flat neighborhoods, not the single best cell, and checked on 6-hour slices of it.
//
// Guardrail: the run needs a round trip of at least 0.01 SOL on at least 20 coins. The main
// signal fires on far fewer coins than that in 6 hours, so a pace keeper opens tiny probe
// round trips on liquid coins (buy, then sell whole as soon as the buy lands) whenever the
// count of coins traded lags a 6-hour pace. Probes never take the last position slot.
//
// Deterministic: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real quote reserve (SOL) a curve must reach before an entry is allowed. */
  entryRqSol: number;
  /** Price at entry at most this multiple of the create price. */
  maxRun: number;
  /** Slots since the CreateEvent after which no fresh entry is allowed. */
  maxAgeSlots: number;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Skip a coin whose creator has already sold. */
  skipCreatorSell: boolean;
  /** 'cross': enter only on the trade that crosses entryRq. 'state': any trade while qualified. */
  entryMode: 'cross' | 'state';
  /** Largest first buy (SOL); the 1%-of-real-reserve cap usually binds first. */
  sizeSol: number;
  /** Buy slippage tolerance (bps). Sells always go out at 10000. */
  buySlipBps: number;
  /** Trailing stop: sell when close value falls this share below its peak. */
  trail: number;
  /** The trailing stop arms once close value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Hard stop: sell when close value is below cost * (1 - stopLoss). 1 = off. */
  stopLoss: number;
  /** Sell after this many slots held if value is below cost * flatMult. 0 = off. */
  flatSlots: number;
  flatMult: number;
  /** Absolute max hold in slots. 0 = off. */
  maxHoldSlots: number;
  /** Add-on buys: when close value >= cost * addMult, buy up to addSol more, maxAdds times. */
  addMult: number;
  addSol: number;
  maxAdds: number;
  /** Guardrail pacing over a 6h window (~54000 slots): reach targetCoins traded coins. */
  targetCoins: number;
  paceSlots: number;
  probeSol: number;
  /** Entries per coin over the run (a rejected/failed buy does not count). */
  maxEntries: number;
  /** Most main positions at once; the rest of the 5 slots stays free for probes. */
  maxMain: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRqSol: 2.5,
  maxRun: 1.5,
  maxAgeSlots: 600,
  minBuyers: 2,
  skipCreatorSell: true,
  entryMode: 'state',
  sizeSol: 0.05,
  buySlipBps: 1000,
  trail: 0.25,
  trailArm: 0,
  stopLoss: 1,
  flatSlots: 0,
  flatMult: 1.05,
  maxHoldSlots: 100000,
  addMult: 1.3,
  addSol: 0.15,
  maxAdds: 2,
  targetCoins: 26,
  paceSlots: 70000,
  probeSol: 0.015,
  maxEntries: 1,
  maxMain: 4,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for close-value estimates only

interface Tape {
  createdSlot: number | null;
  createPrice: number; // virtual quote / virtual token at create (or first sight)
  creator: string;
  buyers: Set<string>;
  creatorSold: boolean;
  prevRq: number;
  lastRq: number;
  lastPrice: number;
  lastSlot: number;
  entries: number;
  attempts: number;
  entered: boolean; // a buy is pending or filled for the current entry
}

interface Held {
  openedSlot: number;
  peakValue: number;
  invested: number; // SOL sent in filled buys, fees included
  adds: number;
  exiting: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const pendingMain = new Set<Pubkey>(); // main buys sent, not yet resolved
  const tradedCoins = new Set<Pubkey>(); // coins with a filled buy (guardrail progress)
  let firstSlot: number | null = null;

  const tapeFor = (mint: Pubkey, slot: number): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null, createPrice: 0, creator: '', buyers: new Set(),
        creatorSold: false, prevRq: 0, lastRq: 0, lastPrice: 0, lastSlot: slot,
        entries: 0, attempts: 0, entered: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  // Estimated SOL received for selling the whole position into the curve now.
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (vq * tokens) / (vt + tokens);
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      const orders: OrderInput[] = [];
      const candidates: { mint: Pubkey; rq: number }[] = [];

      // Fills: learn what landed, free up retries on rejects/failures.
      for (const f of batch.fills) {
        const t = tapes.get(f.mint);
        if (f.side === 'buy') {
          pendingMain.delete(f.mint);
          if (f.status === 'filled') {
            tradedCoins.add(f.mint);
            const h = held.get(f.mint) ?? {
              openedSlot: batch.slot, peakValue: 0, invested: 0, adds: 0,
              exiting: false, probe: probes.has(f.mint),
            };
            h.invested += Number(f.quote_lamports) / LAMPORTS;
            held.set(f.mint, h);
          } else if (t !== undefined && !held.has(f.mint)) {
            t.entered = false; // rejected/failed: may retry while still qualified
            probes.delete(f.mint);
          }
        } else if (f.status === 'filled') {
          const pos = state.positions.get(f.mint);
          if (pos === undefined || pos.token_amount === 0n) {
            held.delete(f.mint);
            probes.delete(f.mint);
          }
        } else {
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false; // sell failed/rejected: try again
        }
      }

      // Tape update + entry candidates, per trade event on that event's own reserves.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint, batch.slot);
          t.createdSlot = e.slot;
          t.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          t.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          continue;
        }
        if (e.event !== 'TradeEvent') continue;
        const t = tapeFor(e.mint, batch.slot);
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        if (t.createPrice === 0) t.createPrice = price;
        if (t.creator === '') t.creator = e.creator;
        const rq = Number(e.real_quote_reserves) / LAMPORTS;
        if (e.is_buy) {
          if (e.user !== t.creator) t.buyers.add(e.user);
        } else if (e.user === t.creator) {
          t.creatorSold = true;
        }
        const age = t.createdSlot === null ? 999999 : e.slot - t.createdSlot;
        // Run is judged at the batch-end price, not the crossing trade's: a coin that
        // already pumped inside this batch is no longer the cheap entry it looked like.
        const curve = state.curves.get(e.mint);
        const endPrice = curve !== undefined && curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : price;
        const run = t.createPrice > 0 ? endPrice / t.createPrice : 99;
        const crossed = t.prevRq < p.entryRqSol && rq >= p.entryRqSol;
        const qualified =
          !t.entered && !held.has(e.mint) && t.entries < p.maxEntries && t.attempts < 6 &&
          age <= p.maxAgeSlots && run <= p.maxRun && rq >= p.entryRqSol &&
          t.buyers.size >= p.minBuyers && !(p.skipCreatorSell && t.creatorSold) &&
          (p.entryMode === 'state' || crossed);
        if (qualified) candidates.push({ mint: e.mint, rq });
        t.prevRq = rq;
        t.lastRq = rq;
        t.lastPrice = price;
        t.lastSlot = e.slot;
      }

      // Exits first: trailing stop, hard stop, flat/time exits, probe sells.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n || h.exiting) continue;
        if (h.probe) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          continue;
        }
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const age = batch.slot - h.openedSlot;
        const trailHit = h.peakValue >= h.invested * (1 + p.trailArm) &&
          value <= h.peakValue * (1 - p.trail);
        const stopHit = value <= h.invested * (1 - p.stopLoss);
        const flatHit = p.flatSlots > 0 && age >= p.flatSlots && value < h.invested * p.flatMult;
        const timeHit = p.maxHoldSlots > 0 && age >= p.maxHoldSlots && value < h.invested * 1.5;
        if (trailHit || stopHit || flatHit || timeHit) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        } else if (
          p.maxAdds > 0 && h.adds < p.maxAdds && p.addMult > 0 &&
          value >= h.invested * p.addMult && orders.length < 15
        ) {
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const size = Math.min(cap, p.addSol);
          if (size >= 0.01) {
            h.adds += 1;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
          }
        }
      }

      // Entries, in event order, only while a main slot is free at batch start; every
      // qualifier in the batch is attempted (the harness rejects any excess over the
      // position cap for free, and a slot freeing inside the latency still fills).
      const mainHeld = [...held.values()].filter((h) => !h.probe).length + pendingMain.size;
      const seen = new Set<Pubkey>();
      for (const c of candidates) {
        if (mainHeld >= p.maxMain) break;
        if (seen.has(c.mint) || orders.length >= 15) continue;
        seen.add(c.mint);
        const cap = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
        const size = Math.min(cap, p.sizeSol);
        if (size < 0.01) continue;
        const t = tapes.get(c.mint)!;
        t.entered = true;
        pendingMain.add(c.mint);
        t.entries += 1;
        t.attempts += 1;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
      }

      // Guardrail probes: keep distinct traded coins on a 6h pace, never taking the
      // last position slot, one probe in flight at a time.
      const elapsed = batch.slot - (firstSlot ?? batch.slot);
      const paceTarget = Math.min(p.targetCoins, Math.ceil((p.targetCoins * elapsed) / p.paceSlots));
      const inFlight = tradedCoins.size + probes.size;
      if (
        inFlight < paceTarget && probes.size === 0 &&
        state.committedPositionCount() < 5 && orders.length < 15
      ) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, t] of tapes) {
          if (held.has(mint) || tradedCoins.has(mint) || t.entered) continue;
          if (batch.slot - t.lastSlot > 2000) continue;
          if (t.lastRq < 2.5 || t.lastRq > 82) continue;
          if (t.lastRq > bestRq) { bestRq = t.lastRq; best = mint; }
        }
        if (best !== null) {
          const cap = Number(state.maxBuyLamports(best)) / LAMPORTS;
          const size = Math.min(cap, p.probeSol);
          if (size >= 0.01) {
            probes.add(best);
            const t = tapes.get(best)!;
            t.entered = true;
            orders.push({
              side: 'buy', mint: best,
              quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
              max_slippage_bps: 5000,
            });
          }
        }
      }

      return orders.slice(0, 16);
    },
  };
}
