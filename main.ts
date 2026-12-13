// Tidepool: a six-hour paper replay on fresh pump.fun bonding curves.
//
// The shape of this market punishes activity. Every round trip pays the curve
// fee on both legs, a fixed transaction fee on every order, and price impact
// against a shallow reserve when selling. Most newborn curves also sag back
// toward the price they were born at, so a book that keeps swapping one
// mediocre coin for the next reliably bleeds. Tidepool therefore treats
// trading as a scarce resource: a coin must argue its way in with a points
// score, it starts small, and it only receives more paper SOL after it has
// already moved in our favour while buyers still dominate the tape.
//
// Two jobs run side by side and never share a slot. Four slots hunt profit
// ("conviction" positions, held patiently, trimmed once into strength, then
// trailed). The fifth slot exists purely to satisfy the competition bar of
// twenty round trips of at least 0.01 SOL: it takes tiny, short, boring
// trips until the count is comfortably past the bar, then retires and its
// slot joins the profit book. Mixing those jobs is how a bot ends up either
// churning its whole book for compliance or missing the bar entirely.
//
// Nothing here reads a clock, a random source, or the network. Every decision
// is a pure function of the hello, the batches seen so far, and the orders
// already sent, so the grader's two executions agree byte for byte.

import { runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export interface Knobs {
  /** Total paper SOL a single conviction coin may absorb across all adds. */
  budgetSol: number;
  /** A conviction coin older than this (seconds since create) is passed over. */
  oldestEntrySec: number;
  /** Reserve band, in real SOL, where a first buy is both meaningful and early. */
  reserveFloorSol: number;
  reserveCeilSol: number;
  /** Price may be at most this multiple of the birth price at first entry. */
  entryMultCeil: number;
  /** Lookback window for the buy/sell tape. */
  tapeSec: number;
  /** Minimum points score (see scoreCandidate) for a conviction entry. */
  scoreBar: number;
  /** Adds require price at least this multiple of the first fill's price. */
  addMult: number;
  /** Sell half the position once marked value reaches this multiple of cost. */
  trimMult: number;
  /** Sell everything at this multiple of cost, no questions asked. */
  bankMult: number;
  /** Peak multiple of entry price that arms the trailing exit. */
  trailArmMult: number;
  /** Fraction below the peak price that triggers the trailing exit. */
  trailGiveback: number;
  /** Marked value at or below this fraction of cost is a broken thesis. */
  breakFrac: number;
  /** Round trips the quota slot aims to complete (bar is twenty). */
  quotaTrips: number;
}

export const DEFAULT_KNOBS: Knobs = {
  // Tuned down from 1.5 after local grading: the larger budget let one
  // pyramided loser (-0.84 SOL on the dev window) swallow the winners.
  // Sweeping this one knob (1.5 / 1.0 / 0.8 / 0.6) peaked at 0.8 SOL.
  budgetSol: 0.8,
  oldestEntrySec: 540,
  reserveFloorSol: 3,
  reserveCeilSol: 28,
  entryMultCeil: 2.4,
  tapeSec: 75,
  scoreBar: 62,
  addMult: 1.08,
  trimMult: 1.9,
  bankMult: 3.2,
  trailArmMult: 2.6,
  trailGiveback: 0.35,
  breakFrac: 0.32,
  quotaTrips: 26,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
const SMALLEST_SANE_BUY_SOL = 0.02; // under this the fixed tx fee dominates
const QUOTA_STAKE_SOL = 0.021; // clears the 0.01 SOL round-trip bar, barely
const BUY_SLIPPAGE_BPS = 900; // two slots of latency move young curves a lot
const SELL_SLIPPAGE_BPS = 6_000; // an exit refused on slippage is not an exit
const REPLAY_SEC = 6 * 3600;
const LAST_CONVICTION_SEC = REPLAY_SEC - 1800; // no fresh theses in the last half hour
const LAST_QUOTA_SEC = REPLAY_SEC - 900; // quota trips are short; they may run later
const FLATTEN_SEC = REPLAY_SEC - 300; // close our own book before the replay does
const CONVICTION_SLOTS = 4; // the fifth slot is the quota lane until it retires
const CASH_CUSHION_SOL = 0.15; // never spend the book down to the last lamport
const ADD_COOLDOWN_SEC = 25; // adds are spaced so one hot minute cannot drain the budget
const EXIT_RETRY_SEC = 60; // a sent exit that never landed gets sent again after this

interface TapePrint {
  at: number;
  sol: number;
  buy: boolean;
  wallet: string;
}

interface CoinFile {
  bornAt: number;
  birthPrice: number; // 0 when the create predates the window: never eligible
  lastSeenAt: number;
  tape: TapePrint[];
  convictionTried: boolean;
  quotaTried: boolean;
}

interface BookEntry {
  lane: 'conviction' | 'quota';
  firstPrice: number;
  peakPrice: number;
  openedAt: number;
  committedSol: number; // buy SOL sent so far, filled or not
  trimmed: boolean;
  lastAddAt: number;
  exitSentAt: number; // 0 when no full exit is outstanding
}

interface TapeSummary {
  buySol: number;
  sellSol: number;
  distinctBuyers: number;
}

export class TidepoolBot implements Bot {
  readonly #knobs: Knobs;
  readonly #files = new Map<string, CoinFile>();
  readonly #book = new Map<string, BookEntry>();
  readonly #completedTrips = new Set<string>();
  #windowStart = 0;
  #now = 0;

  constructor(knobs: Knobs = DEFAULT_KNOBS) {
    this.#knobs = knobs;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.#absorb(batch);
    const orders: OrderInput[] = [];
    this.#planExits(state, orders);
    this.#planEntries(state, batch, orders);
    if (batch.seq % 2000 === 1999) this.#forgetStaleFiles();
    return orders;
  }

  // ------------------------------------------------------------------ intake

  #absorb(batch: Batch): void {
    for (const event of batch.events) {
      const at = Number(event.timestamp);
      if (at > this.#now) this.#now = at;
      if (this.#windowStart === 0 && at > 0) this.#windowStart = at;

      if (event.event === 'CreateEvent') {
        if (!this.#files.has(event.mint)) {
          this.#files.set(event.mint, {
            bornAt: at,
            birthPrice: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
            lastSeenAt: at,
            tape: [],
            convictionTried: false,
            quotaTried: false,
          });
        }
      } else if (event.event === 'TradeEvent') {
        let file = this.#files.get(event.mint);
        if (file === undefined) {
          // First sighting is mid-flight: age and birth price are unknowable,
          // so this coin is filed as ineligible for both lanes.
          file = {
            bornAt: at - this.#knobs.oldestEntrySec - 1,
            birthPrice: 0,
            lastSeenAt: at,
            tape: [],
            convictionTried: true,
            quotaTried: true,
          };
          this.#files.set(event.mint, file);
        }
        file.lastSeenAt = at;
        file.tape.push({
          at,
          sol: Number(event.quote_amount) / LAMPORTS_PER_SOL,
          buy: event.is_buy,
          wallet: event.user,
        });
        while (file.tape.length > 0 && at - file.tape[0]!.at > 360) file.tape.shift();
      }
    }
    for (const fill of batch.fills) {
      if (fill.side !== 'sell' || fill.status !== 'filled') continue;
      const entry = this.#book.get(fill.mint);
      if (entry !== undefined && entry.committedSol >= 0.01) {
        this.#completedTrips.add(fill.mint);
      }
    }
  }

  #tape(file: CoinFile, windowSec: number): TapeSummary {
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const print of file.tape) {
      if (this.#now - print.at > windowSec) continue;
      if (print.buy) {
        buySol += print.sol;
        buyers.add(print.wallet);
      } else {
        sellSol += print.sol;
      }
    }
    return { buySol, sellSol, distinctBuyers: buyers.size };
  }

  // ------------------------------------------------------------------ exits

  #planExits(state: BotState, orders: OrderInput[]): void {
    const elapsed = this.#now - this.#windowStart;
    const orderCap = state.hello.caps.max_orders_per_batch;

    for (const [mint, holding] of state.positions) {
      const entry = this.#book.get(mint);
      if (entry === undefined) continue;

      if (entry.exitSentAt !== 0) {
        // The exit may have failed its seeded draw or bounced off slippage.
        // If the position is still here, no sell is in flight, and enough
        // time has passed, the exit simply never landed: send it again
        // rather than letting a dead order squat on a slot for hours. This
        // matters most for the quota lane, where one stuck trip silently
        // freezes the round-trip count below the bar.
        const sellInFlight = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
        if (sellInFlight || this.#now - entry.exitSentAt < EXIT_RETRY_SEC) continue;
        entry.exitSentAt = 0;
      }

      const price = spotPrice(state, mint);
      if (price <= 0) continue;
      if (price > entry.peakPrice) entry.peakPrice = price;

      const markedSol = (Number(holding.token_amount) * price) / LAMPORTS_PER_SOL;
      const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
      const heldSec = this.#now - entry.openedAt;
      const peakMult = entry.firstPrice > 0 ? entry.peakPrice / entry.firstPrice : 1;

      let sellAll = elapsed >= FLATTEN_SEC;
      let sellHalf = false;

      if (!sellAll && entry.lane === 'quota') {
        // Quota trips leave quickly in either direction; the count is the job.
        sellAll =
          (costSol > 0 && markedSol >= costSol * 1.35) ||
          (costSol > 0 && markedSol <= costSol * 0.75) ||
          heldSec >= 480;
      } else if (!sellAll) {
        // Conviction exits are lazy by design. Trimming half into strength
        // banks the fees and part of the win while the remainder keeps the
        // upside that actually decides a sprint; the trail then protects a
        // genuine runner, and only a collapsed mark or a long, dead hold
        // forces a full exit. The birth-price floor bounds quiet losers.
        sellHalf = !entry.trimmed && costSol > 0 && markedSol >= costSol * this.#knobs.trimMult;
        const file = this.#files.get(mint);
        const recentBuys = file === undefined ? 0 : this.#tape(file, 120).buySol;
        sellAll =
          (costSol > 0 && markedSol >= costSol * this.#knobs.bankMult) ||
          (peakMult >= this.#knobs.trailArmMult &&
            price <= entry.peakPrice * (1 - this.#knobs.trailGiveback)) ||
          (costSol > 0 && markedSol <= costSol * this.#knobs.breakFrac) ||
          (heldSec >= 3600 && costSol > 0 && markedSol < costSol * 0.65 && recentBuys < 0.3);
      }

      if (orders.length >= orderCap) continue;
      if (sellAll) {
        entry.exitSentAt = this.#now;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      } else if (sellHalf) {
        entry.trimmed = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount / 2n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // Drop book entries whose position is gone and whose buy is no longer in
    // flight (sold, completed, written off, or the buy itself failed).
    for (const mint of [...this.#book.keys()]) {
      if (state.positions.has(mint)) continue;
      const buyInFlight = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!buyInFlight) this.#book.delete(mint);
    }
  }

  // ------------------------------------------------------------------ entries

  /**
   * Points for a conviction candidate, 0..~110. Buy-tape strength and breadth
   * dominate; a reserve in the sweet band and a price still near birth add a
   * little; chasing an already-extended multiple is penalised. A single
   * threshold keeps the trade-off in one auditable place.
   */
  #scoreCandidate(args: {
    reserveSol: number;
    mult: number;
    tape: TapeSummary;
  }): number {
    const { reserveSol, mult, tape } = args;
    const flow = tape.buySol + tape.sellSol;
    const buyShare = flow > 0 ? tape.buySol / flow : 0;
    let points = 0;
    points += Math.min(tape.buySol, 4) * 8; // up to 32 for real buy volume
    points += buyShare * 30; // up to 30 for one-sided flow
    points += Math.min(tape.distinctBuyers, 12) * 2; // up to 24 for breadth
    if (reserveSol >= 5 && reserveSol <= 18) points += 12; // sweet band
    else if (reserveSol >= this.#knobs.reserveFloorSol) points += 5;
    if (mult <= 1.5) points += 10; // still early
    else if (mult > 2) points -= 12; // already extended
    return points;
  }

  #planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const knobs = this.#knobs;
    const elapsed = this.#now - this.#windowStart;
    if (elapsed >= LAST_QUOTA_SEC) return;

    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
    let committed = state.committedPositionCount();

    const quotaDone = this.#completedTrips.size >= knobs.quotaTrips;
    const quotaBusy = [...this.#book.values()].some((e) => e.lane === 'quota' && e.exitSentAt === 0);
    const convictionOpen = [...this.#book.values()].filter((e) => e.lane === 'conviction').length;
    let convictionSlots =
      (quotaDone ? caps.max_open_positions : CONVICTION_SLOTS) - convictionOpen;

    const considered = new Set<string>();
    for (const event of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = event.mint;
      if (considered.has(mint)) continue;
      considered.add(mint);

      const file = this.#files.get(mint);
      if (file === undefined || file.birthPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = spotPrice(state, mint);
      if (price <= 0) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
      if (capSol < SMALLEST_SANE_BUY_SOL) continue;

      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      const ageSec = this.#now - file.bornAt;
      const mult = price / file.birthPrice;
      const tape = this.#tape(file, knobs.tapeSec);
      const flow = tape.buySol + tape.sellSol;
      const buyShare = flow > 0 ? tape.buySol / flow : 0;

      const existing = this.#book.get(mint);
      if (existing !== undefined) {
        // Pyramiding, with three locks: the coin must already be winning,
        // buyers must still dominate, and adds are spaced in time. Size is
        // earned by the coin; a merely-alive position gets no more money.
        if (existing.lane !== 'conviction' || existing.exitSentAt !== 0) continue;
        if (existing.committedSol >= knobs.budgetSol) continue;
        if (this.#now - existing.lastAddAt < ADD_COOLDOWN_SEC) continue;
        if (price < existing.firstPrice * knobs.addMult) continue;
        if (buyShare < 0.55 || reserveSol > 85) continue;
        const amount = Math.min(capSol, knobs.budgetSol - existing.committedSol);
        if (amount < SMALLEST_SANE_BUY_SOL || freeSol < amount + txSol + CASH_CUSHION_SOL) continue;
        existing.committedSol += amount;
        existing.lastAddAt = this.#now;
        freeSol -= amount + txSol;
        orders.push(buyOrder(mint, amount));
        continue;
      }

      if (committed >= caps.max_open_positions) continue;

      const score = this.#scoreCandidate({ reserveSol, mult, tape });
      const conviction =
        elapsed < LAST_CONVICTION_SEC &&
        !file.convictionTried &&
        convictionSlots > 0 &&
        ageSec <= knobs.oldestEntrySec &&
        reserveSol >= knobs.reserveFloorSol &&
        reserveSol <= knobs.reserveCeilSol &&
        mult <= knobs.entryMultCeil &&
        tape.buySol >= 1.2 &&
        buyShare >= 0.58 &&
        tape.distinctBuyers >= 5 &&
        score >= knobs.scoreBar;
      if (conviction) {
        const amount = Math.min(capSol, knobs.budgetSol);
        if (amount < SMALLEST_SANE_BUY_SOL || freeSol < amount + txSol + CASH_CUSHION_SOL) continue;
        file.convictionTried = true;
        this.#book.set(mint, {
          lane: 'conviction',
          firstPrice: price,
          peakPrice: price,
          openedAt: this.#now,
          committedSol: amount,
          trimmed: false,
          lastAddAt: this.#now,
          exitSentAt: 0,
        });
        freeSol -= amount + txSol;
        committed += 1;
        convictionSlots -= 1;
        orders.push(buyOrder(mint, amount));
        continue;
      }

      // The quota lane: young, cheap, small, gone again within eight minutes.
      // One at a time, only while the trip count is short.
      const quota =
        !quotaDone &&
        !quotaBusy &&
        !file.quotaTried &&
        ageSec <= 300 &&
        reserveSol >= 2 &&
        reserveSol <= 25 &&
        mult <= 2.2 &&
        tape.distinctBuyers >= 3;
      if (!quota) continue;
      const amount = Math.min(capSol, QUOTA_STAKE_SOL);
      if (amount < 0.011 || freeSol < amount + txSol) continue;
      file.quotaTried = true;
      this.#book.set(mint, {
        lane: 'quota',
        firstPrice: price,
        peakPrice: price,
        openedAt: this.#now,
        committedSol: amount,
        trimmed: false,
        lastAddAt: this.#now,
        exitSentAt: 0,
      });
      freeSol -= amount + txSol;
      committed += 1;
      orders.push(buyOrder(mint, amount));
      break; // one quota trip per batch at most; conviction can use later batches
    }
  }

  #forgetStaleFiles(): void {
    for (const [mint, file] of this.#files) {
      if (!this.#book.has(mint) && this.#now - file.lastSeenAt > 3600) {
        this.#files.delete(mint);
      }
    }
  }
}

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function buyOrder(mint: string, amountSol: number): OrderInput {
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS_PER_SOL)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

export function createTidepool(knobs: Knobs = DEFAULT_KNOBS): Bot {
  return new TidepoolBot(knobs);
}

// Only run when this file is the program the grader launched, so a local
// harness can import the strategy class without starting the protocol loop.
const launchedAs = process.argv[1] ?? '';
if (launchedAs.endsWith('main.ts') || launchedAs.endsWith('main.js')) {
  await runBot(createTidepool());
}
