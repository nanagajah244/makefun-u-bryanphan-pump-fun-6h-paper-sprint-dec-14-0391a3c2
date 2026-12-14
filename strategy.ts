// Graduation-momentum paper-trading strategy for pump.fun bonding curves.
//
// Idea: most new coins bleed fees if traded indiscriminately (about 125 bps
// of curve fees per side plus a fixed priority fee per order), and early
// momentum mostly dumps on late buyers. The segment that pays is late in a
// curve's life: a coin with 40+ SOL of real reserve pushing toward
// graduation, price rising at a measured pace, net buy flow clearly
// positive and still positive in the fast window, and several distinct
// buyers (not one wallet painting the tape). Those "core" setups trade at
// full size; looser setups are only tiny guardrail fillers taken when the
// distinct-coin round-trip pace falls behind. Exits are mechanical:
// take-profit, stop-loss, a trailing give-back rule once a trade is well
// in profit, and time stops so a dead coin never occupies one of the five
// position slots for long.
//
// Everything is a pure function of the hello/batch stream: no clock, no
// randomness, no network. The same replay therefore produces byte-identical
// orders on every run.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry parameters -----------------------------------------------------
const WINDOW = 420; // slots of history judged for momentum and flow
const FAST_WINDOW = 90; // slots judged for "is it dumping / going vertical"
const MIN_REAL_SOL = 35; // below this the size cap makes trades dust
const MAX_REAL_SOL = 80; // near graduation the curve can complete under us
const MIN_TRADES_WINDOW = 9;
const MIN_BUYERS_WINDOW = 5;
const MIN_NET_FLOW_SOL = 0.8;
const MIN_BUY_SHARE = 0.65;
const MIN_RETURN_WINDOW = 0.03;
const MAX_RETURN_WINDOW = 0.3;
const MIN_RETURN_FAST = -0.01;
const MAX_RETURN_FAST = 0.18;
const TARGET_SIZE_SOL = 0.35;
const MIN_SIZE_SOL = 0.03;
const BUY_SLIPPAGE_BPS = 200;
const REENTRY_COOLDOWN_SLOTS = 1200;

// ---- exit parameters ------------------------------------------------------
const TAKE_PROFIT = 0.12;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.07; // peak return that arms the trailing exit
const TRAIL_GIVEBACK = 0.045; // exit if return falls this far below the peak
const SOFT_TIME_STOP_SLOTS = 450; // leave if not meaningfully green by then
const SOFT_TIME_MIN_RETURN = 0.02;
const HARD_TIME_STOP_SLOTS = 1200;
const SELL_SLIPPAGE_BPS = 2500;

// Guardrail pacing: the run needs round trips on at least 20 distinct coins.
// If elapsed slots say we are behind that pace, entry filters relax in small
// steps instead of the bot sitting in cash for the whole window.
const PACE_SLOTS_PER_COIN = 1500;
const PACE_TARGET_COINS = 26;

interface TradeMark {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface PriceMark {
  slot: number;
  price: number;
}

interface CoinTrack {
  firstSlot: number;
  lastSlot: number;
  trades: TradeMark[];
  prices: PriceMark[];
  lastBuySlot: number;
  everBought: boolean;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number; // effective SOL per token, fees included
  costSol: number;
  peakReturn: number;
  sellPending: boolean;
}

export class MomentumBot {
  private coins = new Map<string, CoinTrack>();
  private open = new Map<string, OpenTrade>();
  private pendingBuySlot = new Map<string, number>();
  private startSlot: number | null = null;
  private roundTripCoins = new Set<string>();
  private lastPruneSlot = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot === null) this.startSlot = batch.slot;
    this.absorbFills(batch);
    const touched = this.absorbEvents(state, batch);
    this.prune(batch.slot);

    const orders: OrderInput[] = [];
    this.planExits(state, batch, orders);
    this.planEntries(state, batch, touched, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  // -- bookkeeping ----------------------------------------------------------

  private absorbFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        this.pendingBuySlot.delete(fill.mint);
        if (fill.status === 'filled') {
          const tokens = Number(BigInt(fill.token_amount));
          const costSol = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
          this.open.set(fill.mint, {
            entrySlot: batch.slot,
            // Lamports per token, the same units as the curve price
            // (virtual_quote_reserves / virtual_token_reserves).
            entryPrice: tokens > 0 ? Number(BigInt(fill.quote_lamports)) / tokens : 0,
            costSol,
            peakReturn: 0,
            sellPending: false,
          });
          const track = this.coins.get(fill.mint);
          if (track) track.everBought = true;
        }
      } else {
        const trade = this.open.get(fill.mint);
        if (fill.status === 'filled') {
          if (trade && trade.costSol >= 0.01) this.roundTripCoins.add(fill.mint);
          this.open.delete(fill.mint);
        } else if (trade) {
          // A rejected/failed sell leaves the position open; retry next batch
          // (the exit rules will simply fire again).
          trade.sellPending = false;
        }
      }
    }
  }

  private absorbEvents(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        this.track(event.mint, event.slot);
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const track = this.track(event.mint, event.slot);
      track.lastSlot = event.slot;
      track.trades.push({
        slot: event.slot,
        sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
        isBuy: event.is_buy,
        user: event.user,
      });
      const curve = state.curves.get(event.mint);
      if (curve && curve.virtual_token_reserves > 0n) {
        const price =
          Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const last = track.prices[track.prices.length - 1];
        if (!last || last.slot !== event.slot) track.prices.push({ slot: event.slot, price });
        else last.price = price;
      }
      touched.add(event.mint);
    }
    return touched;
  }

  private track(mint: string, slot: number): CoinTrack {
    let track = this.coins.get(mint);
    if (!track) {
      track = { firstSlot: slot, lastSlot: slot, trades: [], prices: [], lastBuySlot: -1e9, everBought: false };
      this.coins.set(mint, track);
    }
    return track;
  }

  private prune(slot: number): void {
    if (slot - this.lastPruneSlot < 500) return;
    this.lastPruneSlot = slot;
    const cutoff = slot - WINDOW - 200;
    for (const [mint, track] of this.coins) {
      while (track.trades.length > 0 && track.trades[0].slot < cutoff) track.trades.shift();
      while (track.prices.length > 1 && track.prices[0].slot < cutoff) track.prices.shift();
      const busy = this.open.has(mint) || this.pendingBuySlot.has(mint);
      if (!busy && track.lastSlot < slot - 4000) this.coins.delete(mint);
    }
  }

  // -- exits ----------------------------------------------------------------

  private planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, holding] of state.positions) {
      const trade = this.open.get(mint);
      if (!trade || trade.sellPending || trade.entryPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.virtual_token_reserves === 0n) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      // Estimated net return if sold now: curve price less ~125 bps sell fee,
      // against the effective entry price that already includes buy fees.
      const ret = (price * 0.9875) / trade.entryPrice - 1;
      if (ret > trade.peakReturn) trade.peakReturn = ret;
      const age = batch.slot - trade.entrySlot;

      const exit =
        ret >= TAKE_PROFIT ||
        ret <= STOP_LOSS ||
        (trade.peakReturn >= TRAIL_ARM && ret <= trade.peakReturn - TRAIL_GIVEBACK) ||
        (age >= SOFT_TIME_STOP_SLOTS && ret < SOFT_TIME_MIN_RETURN) ||
        age >= HARD_TIME_STOP_SLOTS;
      if (!exit) continue;

      trade.sellPending = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // -- entries --------------------------------------------------------------

  private relaxation(slot: number): number {
    // 0 = full filters. Grows when distinct-coin pace falls behind, capped so
    // the bot never degenerates into buying anything that moves.
    const elapsed = slot - (this.startSlot ?? slot);
    const expected = Math.min(PACE_TARGET_COINS, elapsed / PACE_SLOTS_PER_COIN);
    const behind = expected - this.roundTripCoins.size - this.open.size;
    return Math.max(0, Math.min(3, Math.floor(behind / 3)));
  }

  private planEntries(
    state: BotState,
    batch: Batch,
    touched: Set<string>,
    orders: OrderInput[],
  ): void {
    const maxPositions = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    if (committed >= maxPositions) return;
    const relax = this.relaxation(batch.slot);
    const cashSol = Number(state.freeCashLamports()) / LAMPORTS;
    if (cashSol < MIN_SIZE_SOL + 0.01) return;

    interface Candidate {
      mint: string;
      score: number;
      sizeSol: number;
    }
    const candidates: Candidate[] = [];
    // Two tiers: strict "core" setups trade at full size. Looser setups are
    // only taken as tiny guardrail fillers when the distinct-coin pace is
    // behind, so a marginal coin can never cost core-sized money.
    const elapsed = batch.slot - (this.startSlot ?? batch.slot);
    const expectedCoins = Math.min(PACE_TARGET_COINS, elapsed / PACE_SLOTS_PER_COIN);
    const behindPace = expectedCoins - this.roundTripCoins.size - this.open.size >= 2;

    for (const mint of touched) {
      if (this.open.has(mint) || this.pendingBuySlot.has(mint)) continue;
      const curve = state.curves.get(mint);
      const track = this.coins.get(mint);
      if (!curve || !track || curve.complete) continue;
      if (batch.slot - track.lastBuySlot < REENTRY_COOLDOWN_SLOTS) continue;
      // Prefer fresh coins while the distinct-coin guardrail is unmet.
      if (track.everBought && this.roundTripCoins.size < PACE_TARGET_COINS) continue;

      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_SOL - relax || realSol > MAX_REAL_SOL) continue;

      const stats = this.windowStats(track, batch.slot);
      if (!stats) continue;
      if (stats.trades < MIN_TRADES_WINDOW - relax) continue;
      if (stats.buyers < MIN_BUYERS_WINDOW - Math.min(2, relax)) continue;
      if (stats.netFlow < MIN_NET_FLOW_SOL * (1 - 0.18 * relax)) continue;
      if (stats.buyShare < MIN_BUY_SHARE - 0.04 * relax) continue;
      if (stats.retWindow < MIN_RETURN_WINDOW - 0.012 * relax) continue;
      if (stats.retWindow > MAX_RETURN_WINDOW) continue;
      if (stats.retFast < MIN_RETURN_FAST - 0.015 * relax) continue;
      if (stats.retFast > MAX_RETURN_FAST) continue;
      // Buyers must actually be stepping into the dip right now, not merely
      // the price pausing on its way down.
      if (stats.netFlowFast < 0.02) continue;
      if (stats.buyShareFast < 0.52) continue;

      const core =
        realSol >= 40 &&
        stats.netFlow >= 1.0 &&
        stats.buyShare >= 0.68 &&
        stats.trades >= 10 &&
        stats.buyers >= 6;
      if (!core && !behindPace) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sizeSol = core
        ? Math.min(TARGET_SIZE_SOL, capSol * 0.92, cashSol * 0.4)
        : Math.min(0.02, capSol * 0.92);
      if (sizeSol < (core ? MIN_SIZE_SOL : 0.011)) continue;

      // Rank by a blend of momentum quality and flow strength; penalise
      // moves that already ran far in the fast window (late entry risk).
      const score =
        (core ? 10 : 0) +
        stats.retWindow * 2 +
        Math.min(stats.netFlow, 2) * 0.15 +
        stats.buyShare * 0.3 -
        Math.max(0, stats.retFast - 0.12) * 1.5;
      candidates.push({ mint, score, sizeSol });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of candidates) {
      if (committed >= maxPositions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const track = this.coins.get(candidate.mint);
      if (track) track.lastBuySlot = batch.slot;
      this.pendingBuySlot.set(candidate.mint, batch.slot);
      committed += 1;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(candidate.sizeSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  private windowStats(
    track: CoinTrack,
    slot: number,
  ): {
    trades: number;
    buyers: number;
    netFlow: number;
    buyShare: number;
    retWindow: number;
    retFast: number;
    netFlowFast: number;
    buyShareFast: number;
  } | null {
    const from = slot - WINDOW;
    const fastFrom = slot - FAST_WINDOW;
    let trades = 0;
    let buySol = 0;
    let sellSol = 0;
    let buySolFast = 0;
    let sellSolFast = 0;
    const buyers = new Set<string>();
    for (const trade of track.trades) {
      if (trade.slot < from) continue;
      trades += 1;
      if (trade.isBuy) {
        buySol += trade.sol;
        buyers.add(trade.user);
        if (trade.slot >= fastFrom) buySolFast += trade.sol;
      } else {
        sellSol += trade.sol;
        if (trade.slot >= fastFrom) sellSolFast += trade.sol;
      }
    }
    if (trades === 0 || buySol + sellSol <= 0) return null;

    const priceNow = this.priceAt(track, slot);
    const priceWindow = this.priceAt(track, from);
    const priceFast = this.priceAt(track, slot - FAST_WINDOW);
    if (!priceNow || !priceWindow || !priceFast) return null;

    return {
      trades,
      buyers: buyers.size,
      netFlow: buySol - sellSol,
      buyShare: buySol / (buySol + sellSol),
      retWindow: priceNow / priceWindow - 1,
      retFast: priceNow / priceFast - 1,
      netFlowFast: buySolFast - sellSolFast,
      buyShareFast: buySolFast + sellSolFast > 0 ? buySolFast / (buySolFast + sellSolFast) : 0,
    };
  }

  private priceAt(track: CoinTrack, slot: number): number | null {
    // Latest recorded price at or before `slot`; the earliest one if the coin
    // is younger than the lookback (its launch price is the honest base).
    let found: number | null = null;
    for (const mark of track.prices) {
      if (mark.slot > slot) break;
      found = mark.price;
    }
    if (found !== null) return found;
    return track.prices.length > 0 ? track.prices[0].price : null;
  }
}
