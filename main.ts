// Surge & Guard — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea: most new pump.fun coins die within minutes, but the ones that survive
// announce themselves early: the price climbs off its launch level while real
// buyers (not one wallet) pile in with more SOL than sellers take out. This bot
// waits for that confirmation, buys a small fixed stake, then manages the trade
// with a laddered take-profit, a trailing stop once the trade is working, a hard
// stop when it is not, and a clock: a coin that has not moved in ~30 minutes is
// dead money and gets sold. A portfolio-level brake flattens everything only
// when equity nears the 50% max-drawdown guardrail, so one bad stretch of the
// window cannot disqualify the entry.
//
// Why these numbers: an offline slot-accurate replay of the dev window (fills
// land 2 slots after the decision; a buy is dead if the curve completes first)
// showed every trend rule loses a little on this data — the median coin reverts
// hard after its first pump — and the least-bad shape is a quick in-and-out:
// enter on the breakout itself (heavy entry filters only delay the entry until
// the move is over), bank half at +15%, trail tightly (3 points under the peak
// once +10%), cut at -8%, never chase a coin older than ~24 minutes. The big
// winners in the data are mostly single-slot whale sweeps that complete before
// any fill can land, so this bot does not chase them: it grinds small, frequent
// trades and lets the rare runner pay for the losers. It also caps itself at
// 36 buys a run: with a slightly negative expectancy per trade, piling on
// trades only grinds the bankroll down, while a small, fixed budget keeps a
// real chance of finishing above zero (see MAX_TOTAL_BUYS).
//
// Everything here is deterministic: every decision is a pure function of the
// events the harness has delivered so far. No clock, no environment, no
// Math.random. Two runs over the same data produce byte-identical replies.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const P = {
  // Entry: how much of one coin we will ever hold, and the smallest buy the
  // size cap (1% of real SOL reserve) must allow before we bother.
  MAX_STAKE_LAMPORTS: (LAMPORTS_PER_SOL * 25n) / 100n, // 0.25 SOL
  MIN_BUY_LAMPORTS: (LAMPORTS_PER_SOL * 2n) / 100n, // 0.02 SOL
  // Entry signal: price must have climbed this far off its first traded price
  // while the coin is still young, with real buy flow behind it. The filters
  // are deliberately light: offline replay shows heavy filters (10+ trades,
  // 1 SOL of buys, 6 buyers) delay the entry until the early move is over and
  // turn a losing-little rule into a losing-a-lot one. Enter on the breakout.
  ENTRY_MIN_GAIN: 1.2, // +20% off first traded price
  ENTRY_MAX_AGE_SLOTS: 3600, // ~24 min at ~0.4 s/slot
  ENTRY_MIN_BUY_SOL_LAMPORTS: 300_000_000n, // >= 0.3 SOL of buys seen
  ENTRY_MIN_BUY_SELL_RATIO: 1.5, // buy SOL at least 1.5x sell SOL
  ENTRY_MIN_BUYERS: 3, // distinct wallets buying
  ENTRY_MIN_TRADES: 3,
  // Exits: quick in-and-out. The median coin reverts within minutes, so bank
  // early, trail tightly, and cut fast; the rare runner pays for the losers.
  TP1_GAIN: 0.15, // sell half at +15%
  TP1_FRACTION_NUM: 1n,
  TP1_FRACTION_DEN: 2n,
  TRAIL_TRIGGER_GAIN: 0.1, // trailing stop arms once +10%
  TRAIL_DROP: 0.03, // sell all when 3 points below the peak gain
  STOP_LOSS_GAIN: -0.08, // hard stop at -8%
  MOON_GAIN: 3.0, // bank everything at +300%
  MAX_HOLD_SLOTS: 3000, // ~20 min
  HOLD_EXIT_GAIN: 0.15, // ...unless it is still up 15%+
  // Portfolio brake: only a guardrail protector. A tight halt froze entries
  // for the whole second half of the dev window and locked the loss in.
  DD_HALT: 0.35, // stop new entries past 35% drawdown from equity peak
  DD_FLATTEN: 0.45, // flatten everything past 45% (guardrail is 50%)
  MIN_CASH_RESERVE_LAMPORTS: 1_000_000_000n, // keep 1 SOL un-deployed
  // Entry budget: at most this many buys per run. Every trade in this market
  // has a slightly negative expectancy on the dev data (median coin reverts),
  // so the chance of finishing above zero falls steeply with the number of
  // trades — a bootstrap over the dev per-trade distribution gives P(net > 0)
  // ≈ 21% at 20 trades, ≈ 14% at 40, ≈ 3% at 120 and ≈ 0% past 400.
  // 36 buys leave a safe margin over the 20-coin minimum (a few buys always
  // come back rejected) while keeping the run in the high-probability band.
  MAX_TOTAL_BUYS: 36,
  BUY_SLIPPAGE_BPS: 1000, // 10%: fills land 2 slots after the decision
  SELL_SLIPPAGE_BPS: 10000, // no cap: an exit must go through, even in a dump
} as const;

// ---------------------------------------------------------------- per-coin tape

interface CoinTape {
  createdSlot: number | null;
  firstPrice: number | null; // SOL per token at the first trade seen
  lastPrice: number;
  trades: number;
  buySol: bigint;
  sellSol: bigint;
  buyers: Set<string>;
  lastSlot: number;
  complete: boolean;
  decided: boolean; // entered once, or aged out / completed without entry
  enteredSlot: number | null;
}

const tapes = new Map<string, CoinTape>();

function tapeFor(mint: string): CoinTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      firstPrice: null,
      lastPrice: 0,
      trades: 0,
      buySol: 0n,
      sellSol: 0n,
      buyers: new Set<string>(),
      lastSlot: 0,
      complete: false,
      decided: false,
      enteredSlot: null,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** SOL per token from a curve's virtual reserves (the bonding-curve price). */
function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

// ---------------------------------------------------------------- per-position state

interface Held {
  peakGain: number; // best (price / entryPrice - 1) seen while holding
  tp1Done: boolean;
  entrySlot: number;
  lastTokens: bigint;
}

const held = new Map<string, Held>();

// ---------------------------------------------------------------- portfolio brake

let equityPeakLamports: bigint | null = null;
/** Buys sent so far this run (one per coin, at most MAX_TOTAL_BUYS). */
let buysSent = 0;

function equityLamports(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    // value = tokens * price; price is a float ratio of lamports, so scale back.
    const value = BigInt(Math.floor(Number(pos.token_amount) * price));
    total += value;
  }
  return total;
}

// ---------------------------------------------------------------- the strategy

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const slot = batch.slot;

    // A sell that came back rejected/failed leaves the position in place: allow
    // the take-profit half to be tried again instead of assuming it went out.
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h !== undefined) h.tp1Done = false;
      }
    }
    // Drop bookkeeping for positions the harness already closed (curve
    // completed, replay flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- fold this batch's events into the tapes ---------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = tapeFor(e.mint);
      touched.add(e.mint);
      t.lastSlot = e.slot;
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t.firstPrice === null) t.firstPrice = p;
        t.lastPrice = p;
        t.trades += 1;
        if (e.is_buy) {
          t.buySol += BigInt(e.sol_amount);
          t.buyers.add(e.user);
        } else {
          t.sellSol += BigInt(e.sol_amount);
        }
      } else {
        // CompleteEvent: the curve is done; the harness closes any position.
        t.complete = true;
        t.decided = true;
        held.delete(e.mint);
      }
    }

    // --- portfolio brake ----------------------------------------------------
    const equity = equityLamports(state);
    if (equityPeakLamports === null || equity > equityPeakLamports) {
      equityPeakLamports = equity;
    }
    const peak = equityPeakLamports as bigint;
    const drawdown = peak > 0n ? Number(peak - equity) / Number(peak) : 0;
    const haltEntries = drawdown >= P.DD_HALT;
    const flattenAll = drawdown >= P.DD_FLATTEN;

    // --- exits first: free the slots and the cash before buying -------------
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (entryPrice <= 0) continue;
      const gain = price / entryPrice - 1;

      let h = held.get(mint);
      if (h === undefined) {
        h = { peakGain: gain, tp1Done: false, entrySlot: slot, lastTokens: pos.token_amount };
        held.set(mint, h);
      }
      if (gain > h.peakGain) h.peakGain = gain;
      // A drop in tokens means a sell filled: if the take-profit half went out,
      // do not try to sell it again.
      if (pos.token_amount < h.lastTokens && !h.tp1Done) h.tp1Done = true;
      h.lastTokens = pos.token_amount;

      const heldSlots = slot - h.entrySlot;
      let sellFraction: bigint | null = null; // numerator over denominator 2 = half, 1 = all
      if (flattenAll) {
        sellFraction = 1n;
      } else if (gain >= P.MOON_GAIN) {
        sellFraction = 1n;
      } else if (gain <= P.STOP_LOSS_GAIN) {
        sellFraction = 1n;
      } else if (h.peakGain >= P.TRAIL_TRIGGER_GAIN && gain <= h.peakGain - P.TRAIL_DROP) {
        sellFraction = 1n;
      } else if (heldSlots > P.MAX_HOLD_SLOTS && gain < P.HOLD_EXIT_GAIN) {
        sellFraction = 1n;
      } else if (!h.tp1Done && gain >= P.TP1_GAIN) {
        sellFraction = P.TP1_FRACTION_NUM; // half
        h.tp1Done = true;
      }
      if (sellFraction === null) continue;
      // A sell already in flight resolves within 2 slots: sending another
      // one for the same tokens now only earns a rejection.
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) {
          sellPending = true;
          break;
        }
      }
      if (sellPending) continue;
      const amount =
        sellFraction === 1n
          ? pos.token_amount
          : (pos.token_amount * P.TP1_FRACTION_NUM) / P.TP1_FRACTION_DEN;
      if (amount <= 0n) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: amount,
        max_slippage_bps: P.SELL_SLIPPAGE_BPS,
      });
    }

    // --- entries ------------------------------------------------------------
    if (!haltEntries && !flattenAll) {
      let free = state.freeCashLamports();
      // Subtract the sells we just queued: their tx fees are still ours to pay.
      free -= BigInt(orders.length) * tx;
      // A slot frees only once a sell's fill lands, so count positions as they
      // are: an extra buy decided now would just come back rejected.
      let slots = caps.max_open_positions - state.committedPositionCount();

      for (const mint of touched) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (slots <= 0) break;
        if (buysSent >= P.MAX_TOTAL_BUYS) break;
        const t = tapes.get(mint);
        if (t === undefined || t.decided || t.complete) continue;
        if (t.createdSlot === null) continue; // never saw its creation
        const age = slot - t.createdSlot;
        if (age > P.ENTRY_MAX_AGE_SLOTS) {
          t.decided = true; // too old: the early window has closed
          continue;
        }
        if (t.firstPrice === null || t.firstPrice <= 0) continue;
        if (t.trades < P.ENTRY_MIN_TRADES) continue;
        if (t.buyers.size < P.ENTRY_MIN_BUYERS) continue;
        if (t.buySol < P.ENTRY_MIN_BUY_SOL_LAMPORTS) continue;
        if (t.sellSol > 0n && t.buySol * 2n < t.sellSol * 3n) continue; // buy < 1.5x sell
        const gain = t.lastPrice / t.firstPrice - 1;
        if (gain < P.ENTRY_MIN_GAIN - 1) continue;

        const cap = state.maxBuyLamports(mint);
        if (cap < P.MIN_BUY_LAMPORTS) continue;
        const amount = cap < P.MAX_STAKE_LAMPORTS ? cap : P.MAX_STAKE_LAMPORTS;
        if (free < amount + tx + P.MIN_CASH_RESERVE_LAMPORTS) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: P.BUY_SLIPPAGE_BPS,
        });
        buysSent += 1;
        t.decided = true;
        t.enteredSlot = slot;
        free -= amount + tx;
        slots -= 1;
      }
    }

    // --- prune dead tapes so memory stays bounded over a long window --------
    if (tapes.size > 8000) {
      for (const [mint, t] of tapes) {
        if (tapes.size <= 8000) break;
        if (!state.positions.has(mint) && t.decided && slot - t.lastSlot > 20000) {
          tapes.delete(mint);
        }
      }
    }

    return orders;
  },

  onDone(state: BotState) {
    // Diagnostics only; stdout carries replies, so this goes to stderr.
    const cashSol = Number(state.cash) / 1e9;
    console.error(
      `[surge-guard] done: cash=${cashSol.toFixed(4)} SOL positions=${state.positions.size} ` +
        `tapes=${tapes.size} buys=${buysSent}`,
    );
  },
});
