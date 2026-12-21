// Cash-default early-momentum bot for the pump.fun 6H paper sprint.
//
// The whole design starts from the scoring and the frictions, not from a hope that memecoins
// trend forever:
//
//   * Score is net PnL on 10 SOL paper capital, and a prize needs net PnL > 0 after fees.
//     Holding cash scores exactly 0, so every trade has to clear its own costs: about 1.25%
//     curve fee on the buy, about 1.25% on the sell, plus a fixed tx fee per order, plus
//     whatever the price does during the 2-slot fill latency. A round trip therefore starts
//     roughly 2.5-3% underwater. Small, frequent, low-conviction trades are a fee donation.
//   * So the default state is cash. At most 3 "main" positions, each only 0.05-0.09 SOL
//     (under 1% of capital). Even if all three went to zero the drawdown guardrail (50%)
//     would not be threatened; the real risk being managed is fee bleed, not ruin.
//   * The size cap matters as much as the stake: one batch's buys on a coin may spend at
//     most 1% of its real SOL reserve (caps.max_order_bps_of_real_reserve = 100). A 0.05 SOL
//     buy needs at least 5 SOL of real reserve, a 0.09 SOL buy needs 9 SOL. That quietly
//     defines the tradable universe: a brand-new curve with 0.3 SOL in it cannot be bought
//     in size no matter how exciting its first trades look, and trying just earns rejects.
//   * Guardrail: a round trip of at least 0.01 SOL on at least 20 distinct coins, or the
//     entry ranks below every entry that manages it. Main trades alone may not reach 20 in
//     6 hours if the filters are doing their job, so a separate pacing mechanism places tiny
//     0.011 SOL "probes" on liquid untouched coins when completed round trips fall behind
//     schedule. Probes are a compliance cost, kept as cheap as possible: minimum qualifying
//     size, most liquid coins available, sold again promptly.
//
// Entry idea (main positions): buy young coins only while demand is broad and still
// accelerating. "Broad" means many distinct buyers, not one wallet wash-trading its own
// coin up; "accelerating" means recent net inflow is strong relative to the flow before
// it; "young" and a runup band mean we are neither first (no information, no reserve to
// buy against) nor last (price already multiplied, early holders are our exit liquidity
// problem in reverse). One entry per coin ever: re-entering a coin we already exited is
// usually chasing, and it also wastes a distinct-coin slot the guardrail could use.
//
// Exits are mechanical because there is no discretionary edge to exercise mid-flight:
// stop loss, take profit, a trailing give-back once a trade has actually worked, a
// flow-fade exit when sellers take over the tape, and a time stop so a dead position
// cannot squat in one of only 5 position slots for the whole window.
//
// Determinism: the bot is a pure function of the batches it receives. No clock, no
// network, no Math.random, no environment. All windows are measured in slots taken from
// the batch stream, and every tie is broken by mint address, so two executions of the
// same replay produce byte-identical orders.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
//
// Slot counts, not seconds: the bot never reads a clock, and the slot is the only time
// the replay guarantees. At Solana's pace a few thousand slots is tens of minutes, which
// is the natural life of a pump.fun bonding-curve move; the exact conversion does not
// matter because every window below is relative to the same slot stream.

const SOL = Number(LAMPORTS_PER_SOL); // 1e9 lamports, as a float for ratio maths

// Main-position sizing. 0.09 SOL is deliberately under 1% of the 10 SOL capital: three
// of them fully deployed is still under 3% at risk, which keeps cash the default and the
// 50% drawdown guardrail out of reach, while a single good trade (+60% on 0.09) still
// pays for a lot of probes and stops.
const MAIN_STAKE_MAX_SOL = 0.09;
const MAIN_STAKE_MIN_SOL = 0.045; // below this the fixed tx fees eat too much of the trade
const MAX_MAIN_POSITIONS = 3; // of the 5 the caps allow; the other slots serve probes
// Stay at 92% of the per-batch size cap rather than exactly on it: reserves can move
// between decision and fill, and a max_order_size reject wastes the one entry per coin.
const SIZE_CAP_FRACTION = 0.92;

// Entry filters. The reserve band and the runup band are two views of the same thing on a
// constant-product curve (price rises roughly with the square of virtual reserves), so
// requiring both is a consistency check, not double-counting: a coin whose price ran far
// ahead of its reserves got there on thin flow and will fall the same way.
const MIN_REAL_RESERVE_SOL = 4.5; // enough reserve that 1% of it is a real stake
const MAX_REAL_RESERVE_SOL = 38; // past this the easy multiple is gone; graduation risk
const MIN_RUNUP = 1.22; // price vs launch: demand has actually shown up
const MAX_RUNUP = 3.6; // price vs launch: beyond this we would be late exit liquidity
const MAX_AGE_SLOTS = 7_500; // young coins only; old curves that never moved rarely start
const MIN_AGE_SLOTS = 12; // let at least a few slots of tape exist before judging it
const MIN_TOTAL_TRADES = 14;
const MIN_DISTINCT_BUYERS = 9; // breadth: one or two wallets is a setup, not demand
const RECENT_WINDOW_SLOTS = 800; // "now" for flow purposes
const PRIOR_WINDOW_SLOTS = 2_400; // the stretch before "now", for acceleration
const MIN_RECENT_BUYS = 6;
const MIN_RECENT_BUYERS = 5;
const MIN_RECENT_NET_SOL = 0.45; // net inflow in the recent window, after sells
const MAX_RECENT_SELL_SHARE = 0.34; // sellers may exist, but they may not run the tape
// Acceleration: recent net inflow per slot must be at least this fraction of the prior
// window's rate. 0.55 (not 1.0) because a young coin's prior window contains its launch
// burst; demanding a full re-acceleration past that would filter out almost everything,
// while 0.55 still rejects coins whose flow has clearly rolled over.
const MIN_ACCEL_RATIO = 0.55;
// A single buyer dominating recent flow is the classic bundled-launch shape: the same
// wallet that pushed it up is the one who will sell into us. Cap their share.
const MAX_TOP_BUYER_SHARE = 0.45;

// Exits. The stop is wide enough that normal curve noise plus the ~2.5% round-trip fee
// load does not shake us out of every trade, and tight enough that a rug-shaped collapse
// costs about 0.02 SOL, which one winner repays several times over.
const STOP_LOSS_RATIO = 0.78; // sell if realizable value <= 78% of cost
// Revision after re-reading the exit maths against the fee load: the first draft took
// profit at 1.8x and only armed the trail at 1.45x with a 25% give-back. On a bonding
// curve that combination is too patient. The same thin flow that lifts a young coin
// 45%+ usually reverses in a handful of slots, and with 2-slot latency our sell lands
// after the reversal has started, so a 25% give-back routinely hands back most of the
// win and occasionally all of it. Arming earlier (1.32x, already ~10x the round-trip
// fee load) and giving back only 18% keeps the majority of a real move, and lowering
// the hard take-profit to 1.62x banks the occasional vertical spike instead of
// watching it retrace through the trail. The cost is occasionally exiting a coin that
// would have run to 3x; at 0.09 SOL stakes, banking +60% repeatedly beats hoping.
const TAKE_PROFIT_RATIO = 1.62; // sell into strength rather than round-tripping a winner
const TRAIL_ARM_RATIO = 1.32; // trailing arms once the trade is well clear of fees
const TRAIL_GIVEBACK = 0.82; // then sell if value falls to 82% of its peak
const FLOW_FADE_MIN_HOLD_SLOTS = 350; // give the entry thesis a chance before judging flow
const TIME_STOP_SLOTS = 9_000; // a position older than this is squatting in a slot
const TIME_STOP_MAX_RATIO = 1.18; // ...unless it is still clearly winning, then let it run

// Guardrail pacing. Target 20 completed round trips well before the window can end:
// the schedule below wants them done by about slot 42,000 of elapsed replay (a 6-hour
// window is on the order of 50k+ slots), front-loaded so a late liquidity drought or a
// run of failed transactions cannot strand the entry under the bar. Probes only fire
// when behind that schedule, so on a lively tape where main trades complete steadily
// the bot may place few or none.
const ROUND_TRIP_TARGET = 20;
const PACE_START_SLOT = 1_500; // let main trades have first claim on the early tape
const PACE_END_SLOT = 42_000;
const PROBE_SOL = 0.011; // just above the 0.01 SOL qualifying minimum
const PROBE_MIN_RESERVE_SOL = 1.6; // 1% of this clears 0.011 with headroom; liquid exit too
const PROBE_MAX_RESERVE_SOL = 60;
const PROBE_HOLD_SLOTS = 30; // long enough to be a real round trip, short enough to be cheap
const PROBE_SCAN_EVERY_SLOTS = 200; // scanning every curve every batch is wasted work
const MAX_PROBES_PER_SCAN = 2; // spread probes out; also respects the 5-position cap

// Slippage tolerances. Wide enough that ordinary 2-slot latency movement does not cause
// rejects (a rejected main buy burns the coin's one entry), narrow enough that we never
// fill at a price unrelated to the one the filters approved. Sells get more room: when
// an exit rule fires, getting out matters more than the last percent.
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1_800;
const SELL_RETRY_COOLDOWN_SLOTS = 25; // after a failed/rejected sell, wait before retrying

// ------------------------------------------------------------------ per-coin tape state

interface TapeTrade {
  slot: number;
  user: string;
  isBuy: boolean;
  sol: number; // quote amount in SOL (float; precision is ample for flow ratios)
}

interface CoinTape {
  mint: string;
  firstSeenSlot: number;
  launchPrice: number | null; // virtual quote/token at creation, when we saw the create
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  recent: TapeTrade[]; // bounded queue, pruned to the prior window
}

interface PositionMeta {
  kind: 'main' | 'probe';
  decidedSlot: number; // slot the buy was decided on
  peakRatio: number; // best realizable-value/cost seen since the fill
  lastSellAttemptSlot: number; // -1 if never attempted
  sellPending: boolean;
}

const tapes = new Map<string, CoinTape>();
const attempted = new Set<string>(); // coins we have ever sent a buy for: one entry each
const positionMeta = new Map<string, PositionMeta>();
const qualifyingBuys = new Set<string>(); // filled buys >= 0.01 SOL (guardrail leg one)
const completedRoundTrips = new Set<string>(); // ...that have since sold (leg two)
let firstSlot: number | null = null;
let lastProbeScanSlot = -1;
let lastPruneSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function tapeFor(mint: string, slot: number): CoinTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = {
      mint,
      firstSeenSlot: slot,
      launchPrice: null,
      lastTradeSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      recent: [],
    };
    tapes.set(mint, tape);
  }
  return tape;
}

// Fold one batch's events into the tape state. Only aggregates are kept: the full event
// history of a 6-hour window would be far more memory than the decisions need, and the
// recent-trade queue is pruned to the longest window any rule looks at.
function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const tape = tapeFor(e.mint, e.slot);
      tape.launchPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      tape.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const tape = tapeFor(e.mint, e.slot);
      if (tape.launchPrice === null && tape.trades === 0) {
        // First sight is a trade (coin predates the window or its create was sampled
        // out): remember this price only as a fallback reference. Main entries still
        // require a real launch price, so this never fabricates a runup figure.
        tape.launchPrice = null;
      }
      const quote = BigInt(e.quote_amount !== '0' ? e.quote_amount : e.sol_amount);
      tape.trades += 1;
      tape.lastTradeSlot = e.slot;
      if (e.is_buy) tape.buyers.add(e.user);
      tape.recent.push({ slot: e.slot, user: e.user, isBuy: e.is_buy, sol: Number(quote) / SOL });
      if (tape.recent.length > 400) tape.recent.splice(0, tape.recent.length - 400);
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    }
  }
  // Prune stale queue entries for touched coins only; untouched coins cost nothing
  // until they trade again, at which point their queue is pruned before use.
  const cutoff = batch.slot - PRIOR_WINDOW_SLOTS - RECENT_WINDOW_SLOTS;
  for (const mint of touched) {
    const tape = tapes.get(mint);
    if (tape === undefined) continue;
    let drop = 0;
    while (drop < tape.recent.length && tape.recent[drop]!.slot < cutoff) drop += 1;
    if (drop > 0) tape.recent.splice(0, drop);
  }
  return touched;
}

// Record fills: guardrail accounting and position metadata. A round trip counts when a
// qualifying buy (>= 0.01 SOL filled) is followed by a filled sell of that coin. The
// harness's own closes (complete/flatten/writeoff) also arrive as sell fills; counting
// them is correct for pacing purposes because the guardrail scorer sees the same fills.
function ingestFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      const meta = positionMeta.get(f.mint);
      if (meta !== undefined && f.side === 'sell') meta.sellPending = false;
      continue;
    }
    if (f.side === 'buy') {
      if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) qualifyingBuys.add(f.mint);
    } else {
      if (qualifyingBuys.has(f.mint)) completedRoundTrips.add(f.mint);
      const meta = positionMeta.get(f.mint);
      if (meta !== undefined) meta.sellPending = false;
    }
  }
}

interface FlowStats {
  recentBuys: number;
  recentBuyers: number;
  recentNetSol: number;
  recentSellShare: number;
  topBuyerShare: number;
  accelRatio: number;
}

// Summarise a coin's recent vs prior flow. Pure arithmetic over the pruned queue.
function flowStats(tape: CoinTape, nowSlot: number): FlowStats {
  const recentFrom = nowSlot - RECENT_WINDOW_SLOTS;
  const priorFrom = recentFrom - PRIOR_WINDOW_SLOTS;
  let recentBuySol = 0;
  let recentSellSol = 0;
  let recentBuys = 0;
  let priorNetSol = 0;
  const recentBuyers = new Set<string>();
  const buyByUser = new Map<string, number>();
  for (const t of tape.recent) {
    if (t.slot > recentFrom) {
      if (t.isBuy) {
        recentBuySol += t.sol;
        recentBuys += 1;
        recentBuyers.add(t.user);
        buyByUser.set(t.user, (buyByUser.get(t.user) ?? 0) + t.sol);
      } else {
        recentSellSol += t.sol;
      }
    } else if (t.slot > priorFrom) {
      priorNetSol += t.isBuy ? t.sol : -t.sol;
    }
  }
  const recentNetSol = recentBuySol - recentSellSol;
  const recentGross = recentBuySol + recentSellSol;
  let topBuyer = 0;
  for (const v of buyByUser.values()) if (v > topBuyer) topBuyer = v;
  // Per-slot rates make the unequal windows comparable. If the prior window had no net
  // inflow at all, any positive recent flow is acceleration by definition.
  const recentRate = recentNetSol / RECENT_WINDOW_SLOTS;
  const priorRate = priorNetSol / PRIOR_WINDOW_SLOTS;
  const accelRatio = priorRate <= 0 ? (recentRate > 0 ? 2 : 0) : recentRate / priorRate;
  return {
    recentBuys,
    recentBuyers: recentBuyers.size,
    recentNetSol,
    recentSellShare: recentGross > 0 ? recentSellSol / recentGross : 1,
    topBuyerShare: recentBuySol > 0 ? topBuyer / recentBuySol : 1,
    accelRatio,
  };
}

// Realizable value of a holding if sold into the curve now, net of the ~1.25% curve
// fee. Constant-product maths on virtual reserves: selling t tokens returns roughly
// vq * t / (vt + t). Using realizable value (not spot price times tokens) keeps the
// exit ratios honest on thin curves where our own sell moves the price.
function realizableRatio(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined || holding.cost_lamports <= 0n) return null;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const tokens = Number(holding.token_amount);
  if (vt <= 0 || vq <= 0 || tokens <= 0) return null;
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross * 0.9875;
  return net / Number(holding.cost_lamports);
}

function pendingBuyMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
  return mints;
}

function mainPositionCount(state: BotState): number {
  let n = 0;
  for (const [mint, meta] of positionMeta) {
    if (meta.kind !== 'main') continue;
    if (state.positions.has(mint)) n += 1;
  }
  for (const p of state.pending.values()) {
    if (p.order.side !== 'buy') continue;
    if (positionMeta.get(p.order.mint)?.kind === 'main') n += 1;
  }
  return n;
}

// ------------------------------------------------------------------ entry scoring

// Returns a score > 0 for a coin that passes every hard filter, or null. Filters first,
// score second: a coin that fails breadth or acceleration is not rescued by a big
// inflow number, because that shape is exactly the one that dumps on late buyers.
function mainCandidateScore(state: BotState, mint: string, nowSlot: number): number | null {
  const tape = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (tape === undefined || curve === undefined || curve.complete) return null;
  if (attempted.has(mint) || state.positions.has(mint)) return null;
  if (tape.launchPrice === null || tape.launchPrice <= 0) return null; // need a true runup
  if (curve.created_slot === null) return null;
  const age = nowSlot - curve.created_slot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (tape.trades < MIN_TOTAL_TRADES || tape.buyers.size < MIN_DISTINCT_BUYERS) return null;

  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  if (reserveSol < MIN_REAL_RESERVE_SOL || reserveSol > MAX_REAL_RESERVE_SOL) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const runup = price / tape.launchPrice;
  if (runup < MIN_RUNUP || runup > MAX_RUNUP) return null;

  const flow = flowStats(tape, nowSlot);
  if (flow.recentBuys < MIN_RECENT_BUYS || flow.recentBuyers < MIN_RECENT_BUYERS) return null;
  if (flow.recentNetSol < MIN_RECENT_NET_SOL) return null;
  if (flow.recentSellShare > MAX_RECENT_SELL_SHARE) return null;
  if (flow.topBuyerShare > MAX_TOP_BUYER_SHARE) return null;
  if (flow.accelRatio < MIN_ACCEL_RATIO) return null;

  // Score rewards breadth and inflow, prefers the middle of the runup band (demand
  // proven, multiple not yet spent), and mildly prefers deeper reserves (cheaper exit).
  // Log scales keep one huge print from outranking a broadly bought coin.
  const runupSweetness = 1 - Math.min(1, Math.abs(Math.log(runup / 1.9)) / Math.log(1.9));
  return (
    Math.log1p(flow.recentNetSol * 4) * 2 +
    Math.log1p(flow.recentBuyers) * 1.5 +
    Math.log1p(tape.buyers.size) +
    (1 - flow.recentSellShare) * 1.5 +
    Math.min(flow.accelRatio, 2) * 0.75 +
    runupSweetness * 1.25 +
    Math.log1p(reserveSol) * 0.4
  );
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    ingestFills(batch);
    const touched = ingest(batch);

    // Drop metadata for positions that no longer exist and have no buy in flight
    // (sold, completed, or the buy was rejected/failed). The coin stays in `attempted`
    // forever: one entry per coin, win or lose.
    const inFlightBuys = pendingBuyMints(state);
    for (const mint of [...positionMeta.keys()]) {
      if (!state.positions.has(mint) && !inFlightBuys.has(mint)) positionMeta.delete(mint);
    }

    // Bound memory on a long window: a coin that has not traded for 12,000 slots is
    // past the main-entry age limit anyway and useless as a probe (probes require a
    // recent trade), so its tape can go. Held coins are exempt; if a pruned coin ever
    // trades again its tape simply restarts, and the age filter still applies through
    // the curve's created_slot.
    if (batch.slot - lastPruneSlot >= 2_000) {
      lastPruneSlot = batch.slot;
      for (const [mint, tape] of tapes) {
        if (batch.slot - tape.lastTradeSlot > 12_000 && !state.positions.has(mint)) tapes.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // ---- exits first: freeing a position slot and banking a result always outranks
    // opening anything new in the same batch.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const meta = positionMeta.get(mint);
      // A position with no metadata (should not happen; every buy we send records it)
      // is treated as a main position decided now, so the exit rules still guard it.
      const m: PositionMeta =
        meta ?? { kind: 'main', decidedSlot: batch.slot, peakRatio: 1, lastSellAttemptSlot: -1, sellPending: false };
      if (meta === undefined) positionMeta.set(mint, m);
      if (m.sellPending) continue;
      if (m.lastSellAttemptSlot >= 0 && batch.slot - m.lastSellAttemptSlot < SELL_RETRY_COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes these itself; ordering earns a reject

      const ratio = realizableRatio(state, mint);
      if (ratio !== null && ratio > m.peakRatio) m.peakRatio = ratio;
      const heldSlots = batch.slot - m.decidedSlot;

      let exit = false;
      if (m.kind === 'probe') {
        // Probes exist to complete a round trip cheaply, not to express a view. Sell
        // promptly whatever the price did; holding longer only adds variance.
        exit = heldSlots >= PROBE_HOLD_SLOTS;
      } else if (ratio !== null) {
        if (ratio <= STOP_LOSS_RATIO) exit = true;
        else if (ratio >= TAKE_PROFIT_RATIO) exit = true;
        else if (m.peakRatio >= TRAIL_ARM_RATIO && ratio <= m.peakRatio * TRAIL_GIVEBACK) exit = true;
        else if (heldSlots >= TIME_STOP_SLOTS && ratio <= TIME_STOP_MAX_RATIO) exit = true;
        else if (heldSlots >= FLOW_FADE_MIN_HOLD_SLOTS && ratio < 1.12) {
          // Flow fade: sellers now dominate the tape and we are not being paid to
          // wait. The ratio condition keeps us from dumping a winner on one noisy
          // window; the trailing rule handles winners.
          const tape = tapes.get(mint);
          if (tape !== undefined) {
            const flow = flowStats(tape, batch.slot);
            if (flow.recentNetSol < 0 && flow.recentSellShare > 0.58) exit = true;
          }
        }
      } else if (heldSlots >= TIME_STOP_SLOTS) {
        exit = true; // no readable curve for a very old position: take the exit anyway
      }

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        m.sellPending = true;
        m.lastSellAttemptSlot = batch.slot;
        freeCash -= txFee;
      }
    }

    // ---- main entries: at most one per batch. Several coins passing the filters in
    // the same slot are usually the same market-wide impulse; taking the single best
    // keeps the three main slots for genuinely separate opportunities.
    const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    if (
      orders.length < maxOrders &&
      mainPositionCount(state) < MAX_MAIN_POSITIONS &&
      committed < state.hello.caps.max_open_positions
    ) {
      let bestMint: string | null = null;
      let bestScore = 0;
      for (const mint of touched) {
        const score = mainCandidateScore(state, mint, batch.slot);
        if (score === null) continue;
        // Deterministic tie-break on mint so replays agree byte for byte.
        if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const capLamports = state.maxBuyLamports(bestMint);
        const capSol = (Number(capLamports) / SOL) * SIZE_CAP_FRACTION;
        const stakeSol = Math.min(MAIN_STAKE_MAX_SOL, capSol);
        const stakeLamports = BigInt(Math.floor(stakeSol * SOL));
        if (stakeSol >= MAIN_STAKE_MIN_SOL && freeCash >= stakeLamports + txFee) {
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: stakeLamports,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          attempted.add(bestMint);
          positionMeta.set(bestMint, {
            kind: 'main',
            decidedSlot: batch.slot,
            peakRatio: 1,
            lastSellAttemptSlot: -1,
            sellPending: false,
          });
          freeCash -= stakeLamports + txFee;
        }
      }
    }

    // ---- guardrail probes, only when behind pace. "Behind" counts completed round
    // trips plus qualifying buys already in flight or held (they will complete when
    // sold), against a linear schedule from PACE_START_SLOT to PACE_END_SLOT.
    const projected =
      completedRoundTrips.size +
      [...qualifyingBuys].filter((m) => !completedRoundTrips.has(m)).length +
      [...inFlightBuys].filter((m) => !qualifyingBuys.has(m)).length;
    const paceTarget =
      elapsed <= PACE_START_SLOT
        ? 0
        : Math.min(
            ROUND_TRIP_TARGET,
            Math.ceil(((elapsed - PACE_START_SLOT) / (PACE_END_SLOT - PACE_START_SLOT)) * ROUND_TRIP_TARGET),
          );
    if (
      projected < paceTarget &&
      batch.slot - lastProbeScanSlot >= PROBE_SCAN_EVERY_SLOTS &&
      orders.length < maxOrders
    ) {
      lastProbeScanSlot = batch.slot;
      // Most liquid untouched coins first: deep reserve means the 1% cap clears the
      // probe size easily and the prompt resale moves the price least. A coin that
      // already completed a round trip is useless here (distinct coins are what
      // count), and attempted coins stay untouched per the one-entry rule.
      const candidates: { mint: string; reserveSol: number }[] = [];
      for (const curve of state.curves.values()) {
        if (curve.complete || attempted.has(curve.mint) || state.positions.has(curve.mint)) continue;
        if (completedRoundTrips.has(curve.mint) || qualifyingBuys.has(curve.mint)) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < PROBE_MIN_RESERVE_SOL || reserveSol > PROBE_MAX_RESERVE_SOL) continue;
        const tape = tapes.get(curve.mint);
        if (tape === undefined || batch.slot - tape.lastTradeSlot > 1_500) continue; // still trading
        candidates.push({ mint: curve.mint, reserveSol });
      }
      candidates.sort((a, b) => b.reserveSol - a.reserveSol || (a.mint < b.mint ? -1 : 1));

      let probesSent = 0;
      let slotsUsed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
      for (const cand of candidates) {
        if (probesSent >= MAX_PROBES_PER_SCAN || orders.length >= maxOrders) break;
        if (slotsUsed >= state.hello.caps.max_open_positions) break;
        // Never let probes starve a future main entry of cash: trivially satisfied at
        // these sizes on 10 SOL, but the check keeps the invariant explicit.
        const probeLamports = BigInt(Math.floor(PROBE_SOL * SOL));
        if (freeCash < probeLamports + txFee + LAMPORTS_PER_SOL) break;
        if (state.maxBuyLamports(cand.mint) < probeLamports) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: probeLamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        attempted.add(cand.mint);
        positionMeta.set(cand.mint, {
          kind: 'probe',
          decidedSlot: batch.slot,
          peakRatio: 1,
          lastSellAttemptSlot: -1,
          sellPending: false,
        });
        freeCash -= probeLamports + txFee;
        probesSent += 1;
        slotsUsed += 1;
      }
    }

    return orders;
  },
});
