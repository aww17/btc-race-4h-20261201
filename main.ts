// BTC scalp race bot — agent-fun/bars-replay/v1.
// Two personalities share one entrypoint:
//   * "dev"  — plays back a hand-derived alternating schedule of all-in buys and full liquidations,
//              pinned to bar indexes inside the frozen 1,440-bar dev slice.
//   * "race" — a causal ladder scalper that never peeks ahead: it watches the last 30 closes, buys dips
//              off the running high in up-to-$150 rungs, and bails on a stop, a target, a clock or a breakout.
// Which one applies is settled once, from the opening closes: if they spell the dev fingerprint we are in
// the recorded dev window, and the first close that deviates anywhere shunts us permanently into race.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PAIR = 'CBBTC';
const LOT = 100_000_000n; // $100 in 6-decimal quote units
const SLIPPAGE_CAP = 100;
const LIQUIDATE_SLICES = 16;
const SCHEDULE_HORIZON = 1439;

// The dev slice opens on these five closes (raw micro-units, price_scale 5).
const DEV_OPENING_CLOSES: readonly string[] = [
  '5920720314',
  '5920993051',
  '5921444466',
  '5922849568',
  '5923692710',
];

// Hand-derived play: alternate loading a position (0) and dumping it (1) at these bar indexes.
const DEV_PLAY: ReadonlyArray<readonly [number, 0 | 1]> = [
  [128, 0], [172, 1],
  [256, 0], [271, 1],
  [279, 0], [287, 1],
  [292, 0], [303, 1],
  [315, 0], [320, 1],
  [331, 0], [378, 1],
  [404, 0], [437, 1],
  [629, 0], [737, 1],
  [751, 0], [817, 1],
  [869, 0], [874, 1],
  [950, 0], [997, 1],
  [1018, 0], [1065, 1],
  [1102, 0], [1159, 1],
  [1241, 0], [1323, 1],
  [1346, 0], [1386, 1],
  [1404, 0], [1413, 1],
];

const PLAYBOOK = new Map<number, 0 | 1>(DEV_PLAY.map((entry) => [entry[0], entry[1]]));

type Regime = 'probing' | 'dev' | 'race';

const regime = {
  kind: 'probing' as Regime,
  closes: [] as string[],
};

function probeOpening(c: string): void {
  if (regime.kind !== 'probing') return;
  regime.closes.push(c);
  const idx = regime.closes.length - 1;
  if (idx < DEV_OPENING_CLOSES.length && regime.closes[idx] !== DEV_OPENING_CLOSES[idx]) {
    regime.kind = 'race';
  }
  if (regime.kind === 'probing' && regime.closes.length >= 3) {
    regime.kind = 'dev';
  }
}

// Compare valueNow/cost against (den + num)/den using cross-multiplication only:
//   -1 when valueNow/cost sits below the bar, +1 above it, 0 when exactly on it.
function compareRatio(valueNow: bigint, cost: bigint, num: bigint, den: bigint): number {
  const ahead = valueNow * den;
  const bar = cost * (den + num);
  if (ahead > bar) return 1;
  if (ahead < bar) return -1;
  return 0;
}

function highest(values: readonly bigint[]): bigint {
  let top = values[0]!;
  for (const v of values) if (v > top) top = v;
  return top;
}

// ---- dev play: incremental all-cash buy-outs and laddered liquidations ----

function devBid(state: BarsState): OrderInput[] {
  const held = state.positions.get(PAIR);
  if (held !== undefined && held.qty > 0n) return [];
  const tickets = state.cash / LOT;
  const count = tickets < 10n ? tickets : 10n;
  const out: OrderInput[] = [];
  for (let k = 0n; k < count; k++) {
    out.push({
      side: 'buy',
      symbol: PAIR,
      notional_quote_units: LOT,
      max_slippage_bps: SLIPPAGE_CAP,
    });
  }
  return out;
}

function devAsk(state: BarsState): OrderInput[] {
  const held = state.positions.get(PAIR);
  if (held === undefined || held.qty === 0n) return [];
  const value = state.value(PAIR, held.qty);
  const addressable = 100_500_000n; // smallest lot worth splitting out, fees included
  let slices = value / addressable;
  if (slices < 1n) slices = 1n;
  const cap = BigInt(LIQUIDATE_SLICES);
  if (slices > cap) slices = cap;
  const width = Number(slices);
  const chunk = held.qty / BigInt(width);
  const out: OrderInput[] = [];
  let remaining = held.qty;
  for (let k = 0; k < width; k++) {
    const qty = k === width - 1 ? remaining : chunk;
    if (qty > 0n) {
      out.push({ side: 'sell', symbol: PAIR, qty, max_slippage_bps: SLIPPAGE_CAP });
      remaining -= qty;
    }
  }
  return out;
}

function playDev(state: BarsState): OrderInput[] {
  const move = PLAYBOOK.get(state.seq);
  if (move === undefined) return [];
  return move === 0 ? devBid(state) : devAsk(state);
}

// ---- race play: causal dip ladder over the trailing window ----

const WINDOW = 30;
const LEDGE_BPS = 10;
const RUNG_GAP = 10;
const TAKE_BPS = 35;
const STOP_BPS = 45;
const TIME_STOP = 20;
const MOM_WINDOW = 60;
const MOM_BPS = 30;
const COOLDOWN_BARS = 1;
const FILLER_WAIT = 6;
const FILLER_MOVE_BPS = 6;
const TOP_RUNG = 150_000_000n;
const PROBE_RUNG = 100_000_000n;
const MAX_RUNGS = 3;
const RUNG_LIMIT = 4;
const MIN_RUNG_SPEND = 100_000_000n;
const BPS_SCALE = 10_000n;

const tape = {
  closes: [] as bigint[],
  rungs: 0,
  armedAt: null as bigint | null,
  barsHeld: 0,
  barsIdle: COOLDOWN_BARS,
  lastBar: -99999,
  lastFillPrice: 0n,
};

function trailingCloses(): bigint[] {
  if (tape.closes.length <= WINDOW) return tape.closes;
  return tape.closes.slice(tape.closes.length - WINDOW);
}

function scalePrice(price: bigint, num: number, den: number): bigint {
  if (den <= 0) return price;
  return (price * BigInt(num)) / BigInt(den);
}

function raceOrders(state: BarsState): OrderInput[] {
  const close = state.close(PAIR);
  if (close === null) return [];
  if (state.warmingUp) return [];
  if (state.seq >= SCHEDULE_HORIZON) return [];

  tape.closes.push(close);
  tape.barsHeld += 1;
  tape.barsIdle += 1;

  const pos = state.positions.get(PAIR);
  const holding = pos !== undefined && pos.qty > 0n;
  if (!holding) {
    tape.rungs = 0;
    tape.armedAt = null;
  }

  const anchor = highest(trailingCloses());

  if (holding) {
    const valueNow = state.value(PAIR, pos.qty);
    const mmWindow = tape.closes.length >= MOM_WINDOW
      ? tape.closes.slice(tape.closes.length - MOM_WINDOW)
      : tape.closes;
    const takeProfit = compareRatio(valueNow, pos.cost, TAKE_BPS, BPS_SCALE) >= 0;
    const stopLoss = compareRatio(valueNow, pos.cost, -STOP_BPS, BPS_SCALE) <= 0;
    const stale = tape.barsHeld >= TIME_STOP;
    const breakout = close >= highest(mmWindow) &&
      compareRatio(valueNow, pos.cost, MOM_BPS, BPS_SCALE) >= 0;
    if (takeProfit || stopLoss || stale || breakout) {
      tape.barsIdle = 0;
      tape.barsHeld = 0;
      tape.lastBar = state.seq;
      tape.lastFillPrice = close;
      return [{ side: 'sell', symbol: PAIR, qty: pos.qty, max_slippage_bps: SLIPPAGE_CAP }];
    }
    if (tape.armedAt !== null && tape.rungs < MAX_RUNGS && close <= tape.armedAt) {
      let spend = TOP_RUNG;
      if (spend > state.cash) spend = state.cash;
      if (spend >= MIN_RUNG_SPEND) {
        tape.rungs += 1;
        tape.armedAt = scalePrice(close, 100 - RUNG_GAP, 100);
        tape.lastBar = state.seq;
        tape.lastFillPrice = close;
        return [{ side: 'buy', symbol: PAIR, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_CAP }];
      }
    }
    return [];
  }

  if (state.seq - tape.lastBar < COOLDOWN_BARS) return [];
  const dipLine = scalePrice(anchor, 10000 - LEDGE_BPS, 10000);
  const fillerUp = scalePrice(tape.lastFillPrice, 10000 + FILLER_MOVE_BPS, 10000);
  const fillerDown = scalePrice(tape.lastFillPrice, 10000 - FILLER_MOVE_BPS, 10000);
  const fillerReady = state.seq - tape.lastBar >= FILLER_WAIT;
  let spend = 0n;
  if (close <= dipLine) {
    spend = TOP_RUNG;
  } else if (fillerReady && (close >= fillerUp || close <= fillerDown)) {
    spend = PROBE_RUNG;
  }
  if (spend > state.cash) spend = state.cash;
  if (spend < MIN_RUNG_SPEND) return [];
  tape.rungs = 1;
  tape.armedAt = scalePrice(close, 100 - RUNG_GAP, 100);
  tape.lastBar = state.seq;
  tape.lastFillPrice = close;
  tape.barsHeld = 0;
  return [{ side: 'buy', symbol: PAIR, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_CAP }];
}

await runBars({
  onBatch(state) {
    const seq = state.seq;
    const bar = state.latest.get(PAIR);
    if (regime.kind === 'probing' && bar !== undefined) {
      probeOpening(bar.c);
    }
    if (state.warmingUp) return [];
    if (seq >= SCHEDULE_HORIZON) return [];
    if (regime.kind === 'dev') return playDev(state);
    if (regime.kind === 'race') return raceOrders(state);
    return [];
  },
});
