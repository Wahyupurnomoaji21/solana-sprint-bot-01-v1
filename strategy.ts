// SprintBot: a snipe-and-trail paper trader for the pump.fun bonding-curve replay.
//
// The one structural fact this bot is built on: on a constant-product bonding
// curve the price can never fall far below the price at creation. The virtual
// SOL in a curve starts at 30 SOL and can only leave through sells, and sells
// can only pay out SOL that buys put in (minus fees), so the floor of every
// coin is its create price.
//
// The second fact, measured on the dev window: the pump is fast. After a coin
// first reaches 1 SOL of real reserves, 42% of coins print 1.5x that price
// and 23% print 2x, but the peak arrives a median 58 slots later and 69% of
// coins end below 0.9x their crossing price. A coin bought late, on the
// retrace, never sees the pump again.
//
// So the bot snipes: it buys every fresh coin once, within a short window of
// the moment its real reserves first reach the size-cap minimum, while the
// price is still near its floor. It then trails the position from its best
// marked value, selling the whole position when it gives back a slice of the
// peak, and it times out stale positions so the five open-position slots
// keep turning over. Losers cost a few percent of a small stake; winners
// pay multiples of it.
//
// Everything here is deterministic: bigint ratio comparisons only (no float
// prices, no clock, no randomness), insertion-ordered maps, and every decision
// is a pure function of the batch stream.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface SprintParams {
  /** SOL spent on the single buy of each coin. */
  stakeSol: number;
  /** Entry only once real SOL reserves reach this (SOL); the 1% cap then fits the stake. */
  minRealSol: number;
  /** Entry only while price <= base * entryCeilNum / entryCeilDen. */
  entryCeilNum: number;
  entryCeilDen: number;
  /** Entry only within this many slots of the CreateEvent. */
  maxAgeSlots: number;
  /** Entry only after this many slots have passed since the CreateEvent
   * (lets the early burst pass; the coin must still be alive and climbing). */
  minAgeSlots: number;
  /** Entry only within this many slots of the moment real reserves first
   * reached minRealSol (the crossing). 0 disables the window. */
  maxCrossAgeSlots: number;
  /** Entry only after this many slots have passed since the crossing (lets
   * the crossing burst settle). 0 means enter at the crossing. */
  minCrossAgeSlots: number;
  /** Sell everything once the marked value reaches this multiple of cost.
   * 0 disables the take-profit. */
  takeProfitNum: number;
  takeProfitDen: number;
  /** Sell everything once the marked value falls to this fraction of cost.
   * 0 disables the stop-loss. */
  stopLossNum: number;
  stopLossDen: number;
  /** Sell everything once the marked value falls to this fraction of its
   * best marked value while held (trailing stop). 0 disables it. */
  trailNum: number;
  trailDen: number;
  /** Sell everything once the position is older than this many slots. */
  maxHoldSlots: number;
  /** Curve fee paid on every trade (protocol + creator), in basis points. */
  curveFeeBps: number;
  /** Max slippage the bot tolerates on buys, in basis points. A tight buy
   * slippage refuses fills that ran away in the 2-slot latency; buys that
   * fill cost nothing when refused. */
  buySlipBps: number;
  /** Max slippage the bot tolerates on sells, in basis points. Sells are
   * usually left wide open: a bad fill still beats holding a falling coin. */
  sellSlipBps: number;
}

export const DEFAULT_PARAMS: SprintParams = {
  stakeSol: 0.01,
  minRealSol: 1,
  entryCeilNum: 200,
  entryCeilDen: 100,
  maxAgeSlots: 400000,
  minAgeSlots: 0,
  maxCrossAgeSlots: 900,
  minCrossAgeSlots: 600,
  takeProfitNum: 14,
  takeProfitDen: 10,
  stopLossNum: 97,
  stopLossDen: 100,
  trailNum: 0,
  trailDen: 100,
  maxHoldSlots: 100,
  curveFeeBps: 125,
  buySlipBps: 50,
  sellSlipBps: 10_000,
};

// Calibration note (dev window, kit sim, ~600 variants swept): no variant
// reached a positive dev PnL. The replay's bursts complete in the same slot
// they start (27 of 35 completers), the 2-slot fill latency eats the
// crossing, and every round trip pays ~5% in fees plus mean reversion. The
// defaults above are the least-loss cell found (delay 600, TP 1.4x, tight
// 3% stop, 100-slot hold): -0.078 SOL on dev, 148 trips, 0.8% drawdown.
// They are shipped as the calibrated candidate, NOT as a profitable bot:
// the brief's gate (dev PnL > 0 and stress median > 0) is not met, so this
// entry must not be submitted on these numbers.

interface CoinBook {
  /** Price at creation, as a ratio quote/token in lamports (both bigints). */
  baseQuote: bigint;
  baseToken: bigint;
  createdSlot: number;
  /** Slot real reserves first reached minRealSol; -1 until it happens. */
  crossSlot: number;
  /** True once the bot has sent its one buy (filled or not). */
  decided: boolean;
  /** Slot the buy was decided on, once decided. */
  buySlot: number;
}

export interface ExitRecord {
  mint: Pubkey;
  entryMult: number;
  exitMult: number;
  peakMult: number;
  holdSlots: number;
  reason: 'profit' | 'stop' | 'timeout' | 'complete' | 'flatten' | 'trail';
}

/** Exit records for offline analysis; main.ts ignores this. */
export const DIAG: ExitRecord[] = [];

interface HeldBook {
  entrySlot: number;
  /** Entry price as a ratio quote/token, for diagnostics. */
  entryQuote: bigint;
  entryToken: bigint;
  /** Best marked value (lamports) seen while held. */
  peakValue: bigint;
  /** That best value as a multiple of cost, in milli-units, for diagnostics. */
  peakMultMilli: number;
}

/** Compare two ratios a/b and c/d without floats: returns -1, 0 or 1. */
function cmpRatio(a: bigint, b: bigint, c: bigint, d: bigint): number {
  const left = a * d;
  const right = c * b;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * What the position would be worth if sold into the curve right now:
 * constant-product quote out for the tokens, less the curve fee, less one
 * transaction fee. Returns null when the curve is unknown.
 */
function markValue(
  state: BotState,
  mint: Pubkey,
  tokens: bigint,
): bigint | null {
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vq <= 0n || vt <= 0n || tokens <= 0n) return null;
  const out = (tokens * vq) / (vt + tokens);
  const fee = (out * 125n) / 10_000n;
  const value = out - fee - state.txFeeLamports();
  return value < 0n ? 0n : value;
}

export function createSprintBot(p: SprintParams = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const held = new Map<Pubkey, HeldBook>();
  const stake = BigInt(Math.round(p.stakeSol * 1_000_000_000));
  const minReal = BigInt(Math.round(p.minRealSol * 1_000_000_000));

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const caps = state.hello.caps;

      // 1. Fold the batch's events into the book.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const prev = books.get(e.mint);
          if (prev === undefined) {
            books.set(e.mint, {
              baseQuote: BigInt(e.virtual_quote_reserves),
              baseToken: BigInt(e.virtual_token_reserves),
              createdSlot: e.slot,
              crossSlot: -1,
              decided: false,
              buySlot: -1,
            });
          }
        } else if (e.event === 'CompleteEvent') {
          // A completed curve is closed by the replay itself; nothing to do.
        }
      }

      // Drop books for coins whose position closed (sold or flattened): they
      // may be re-decided only if never bought, so keep `decided` as is.
      for (const [mint, hb] of held) {
        if (!state.positions.has(mint)) {
          const book = books.get(mint);
          const entryMult =
            book !== undefined && hb.entryQuote > 0n
              ? Number((hb.entryQuote * book.baseToken * 1000n) / (hb.entryToken * book.baseQuote)) / 1000
              : 0;
          DIAG.push({
            mint,
            entryMult,
            exitMult: hb.peakValue > 0n ? hb.peakMultMilli / 1000 : 0,
            peakMult: hb.peakMultMilli / 1000,
            holdSlots: now - hb.entrySlot,
            reason: 'flatten',
          });
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      // 2. Exits first: take-profit, stop-loss, stall timeout.
      for (const [mint, hb] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        const value = markValue(state, mint, pos.token_amount);
        if (value === null) continue;
        const cost = pos.cost_lamports;
        // Track the best marked value (lamports) seen while held.
        if (value > hb.peakValue) {
          hb.peakValue = value;
          hb.peakMultMilli = Number((value * 1000n) / cost);
        }
        const hitProfit =
          p.takeProfitNum > 0 &&
          cmpRatio(value, 1n, cost * BigInt(p.takeProfitNum), BigInt(p.takeProfitDen)) >= 0;
        const hitStop =
          p.stopLossNum > 0 &&
          cmpRatio(value, 1n, cost * BigInt(p.stopLossNum), BigInt(p.stopLossDen)) <= 0;
        const hitTrail =
          p.trailNum > 0 &&
          hb.peakValue > 0n &&
          cmpRatio(value, 1n, hb.peakValue * BigInt(p.trailNum), 100n) <= 0;
        const stalled = now - hb.entrySlot >= p.maxHoldSlots;
        if (hitProfit || hitStop || hitTrail || stalled) {
          const book = books.get(mint);
          const entryMult =
            book !== undefined && hb.entryQuote > 0n
              ? Number((hb.entryQuote * book.baseToken * 1000n) / (hb.entryToken * book.baseQuote)) / 1000
              : 0;
          DIAG.push({
            mint,
            entryMult,
            exitMult: Number((value * 1000n) / cost) / 1000,
            peakMult: hb.peakMultMilli / 1000,
            holdSlots: now - hb.entrySlot,
            reason: hitProfit ? 'profit' : hitStop ? 'stop' : hitTrail ? 'trail' : 'timeout',
          });
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: p.sellSlipBps,
          });
        }
      }

      // 3. Entries: one small buy per fresh coin, near its floor.
      // Candidates are the mints that moved this batch (events or marks):
      // their reserves are the ones that can newly fit the stake.
      let free = state.freeCashLamports();
      let slots = caps.max_open_positions - state.committedPositionCount();
      const candidates = new Set<Pubkey>();
      for (const e of batch.events) candidates.add(e.mint);
      for (const m of batch.marks) candidates.add(m.mint);
      // Stamp the crossing for every mint that moved this batch, before any
      // slot or order limit can delay it: the crossing is when real reserves
      // first reach the minimum, and the snipe window is measured from it.
      for (const mint of candidates) {
        const book = books.get(mint);
        if (book === undefined || book.decided || book.crossSlot >= 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves >= minReal) book.crossSlot = now;
      }
      for (const mint of candidates) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (slots <= 0) break;
        const book = books.get(mint);
        if (book === undefined || book.decided) continue;
        if (now - book.createdSlot > p.maxAgeSlots) continue;
        if (now - book.createdSlot < p.minAgeSlots) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < minReal) continue;
        if (book.crossSlot < 0) continue;
        // Snipe only: enter near the crossing, never on a late retrace.
        if (p.maxCrossAgeSlots > 0 && now - book.crossSlot > p.maxCrossAgeSlots) continue;
        // Let the crossing burst settle before entering.
        if (now - book.crossSlot < p.minCrossAgeSlots) continue;
        // Still hugging the floor?
        if (
          cmpRatio(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
            book.baseQuote * BigInt(p.entryCeilNum),
            book.baseToken * BigInt(p.entryCeilDen),
          ) > 0
        ) {
          continue;
        }
        // The 1% size cap must fit the whole stake in one order.
        if (state.maxBuyLamports(mint) < stake) continue;
        if (free < stake + txFee) continue;
        book.decided = true;
        book.buySlot = now;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: stake,
          max_slippage_bps: p.buySlipBps,
        });
        free -= stake + txFee;
        slots -= 1;
      }

      // 4. Remember buys that landed, so exits can be timed from entry.
      // (Positions appear in state.positions on the batch after the fill.)
      for (const [mint, pos] of state.positions) {
        if (!held.has(mint) && pos.token_amount > 0n) {
          const book = books.get(mint);
          const curve = state.curves.get(mint);
          held.set(mint, {
            entrySlot: book !== undefined && book.buySlot >= 0 ? book.buySlot : now,
            entryQuote: curve !== undefined ? curve.virtual_quote_reserves : 0n,
            entryToken: curve !== undefined ? curve.virtual_token_reserves : 0n,
            peakValue: 0n,
            peakMultMilli: 0,
          });
        }
      }

      return orders;
    },
  };
}

export { LAMPORTS_PER_SOL };
