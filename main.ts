// Pump.fun 6h paper replay bot: two-tier momentum entry on bonding-curve runners.
//
// Most new coins die fast, but a coin that triples while still holding at least 8 SOL
// of real reserves has genuine buying behind it. This bot opens a small probe when a
// coin first reaches 2.5x its opening price and adds a larger conviction stake when
// it reaches 3.0x. A position is left alone while buyers keep coming and is sold
// when the tape turns: either the price gives back a small slice of its peak or the
// last eight trades are net sellers by more than 0.10 SOL. A tight 50 bps slippage
// cap on every order means a sell never fills into the middle of a crash leg; it
// waits for the price to steady and retries on the next batch.
//
// The bot is fully deterministic: it never reads the clock, the environment, or any
// random source. Every number it uses comes from the hello message and the batches
// the harness hands it, so two runs over the same data answer identically.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const SOL = LAMPORTS_PER_SOL;
const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;
const SLIPPAGE_BPS = 50;
const MIN_REAL_RESERVES = 8n * SOL;
const FADE_WINDOW = 8;
const HOLD_SLOTS = 100000;
const MIN_BUY_LAMPORTS = 10_000_000n;
const BREADTH_COMMITTED_CAP = 3;

interface Leg {
  entryMult: number;
  stakeLamports: bigint;
  armMult: number;
  trail: number;
  fadeLamports: number;
}

const MAIN: Leg = {
  entryMult: 3.0,
  stakeLamports: 150_000_000n,
  armMult: 3.2,
  trail: 0.03,
  fadeLamports: 100_000_000,
};

const BREADTH: Leg = {
  entryMult: 2.5,
  stakeLamports: 20_000_000n,
  armMult: 2.7,
  trail: 0.04,
  fadeLamports: 100_000_000,
};

interface Coin {
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  realQuoteLamports: number;
  flowLamports: number[];
  buySlot: number;
  leg: Leg | null;
}

// One record per mint ever seen, kept for the whole run so peaks and flows survive
// across batches. A mint that never trades again simply keeps its last record.
const coins = new Map<string, Coin>();
const enteredMain = new Set<string>();
const enteredBreadth = new Set<string>();

function coinFor(mint: string): Coin {
  const existing = coins.get(mint);
  if (existing !== undefined) return existing;
  const fresh: Coin = {
    firstPrice: 0,
    peakPrice: 0,
    lastPrice: 0,
    realQuoteLamports: 0,
    flowLamports: [],
    buySlot: 0,
    leg: null,
  };
  coins.set(mint, fresh);
  return fresh;
}

function curvePrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  if (curve.virtual_token_reserves <= 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  for (const event of batch.events) {
    if (event.event !== "TradeEvent") continue;
    const coin = coinFor(event.mint);
    const price =
      Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
    if (coin.firstPrice === 0) coin.firstPrice = price;
    coin.lastPrice = price;
    if (price > coin.peakPrice) coin.peakPrice = price;
    coin.realQuoteLamports = Number(event.real_quote_reserves);
    const signed = event.is_buy
      ? Number(event.sol_amount)
      : -Number(event.sol_amount);
    coin.flowLamports.push(signed);
    if (coin.flowLamports.length > FADE_WINDOW) coin.flowLamports.shift();
  }

  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === "buy") pendingBuy.add(pending.order.mint);
    else pendingSell.add(pending.order.mint);
  }

  // Exits first: a position whose price gave back its trailing slice, whose recent
  // tape turned net seller, or which has simply been held too long gets sold whole.
  // A mint with an order still in flight is left untouched until that order resolves.
  for (const [mint, holding] of state.positions) {
    if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    const coin = coins.get(mint);
    if (coin === undefined || coin.firstPrice === 0 || coin.leg === null) continue;
    const price = curvePrice(state, mint);
    if (price === null) continue;
    const mult = price / coin.firstPrice;
    const peakMult = coin.peakPrice / coin.firstPrice;
    const leg = coin.leg;
    let netFlow = 0;
    for (const amount of coin.flowLamports) netFlow += amount;
    const faded =
      coin.flowLamports.length >= FADE_WINDOW && netFlow < -leg.fadeLamports;
    const trailed =
      peakMult >= leg.armMult && mult <= peakMult * (1 - leg.trail);
    const stale = state.slot - coin.buySlot >= HOLD_SLOTS;
    if (!faded && !trailed && !stale) continue;
    orders.push({
      side: "sell",
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }

  // Entries: only coins that traded on this batch can be entered, strongest first.
  // A coin qualifies for the conviction leg at 3.0x and for the probe leg at 2.5x,
  // once per leg; probe entries are held back once three slots are already spoken
  // for, so the conviction leg always has room. Every buy is capped at 0.9% of the
  // coin's real reserves, just inside the harness's 1% order-size cap.
  const committed = state.committedPositionCount();
  if (committed < MAX_POSITIONS && orders.length < MAX_ORDERS_PER_BATCH) {
    const candidates: { mult: number; mint: string; leg: Leg }[] = [];
    for (const event of batch.events) {
      if (event.event !== "TradeEvent") continue;
      const mint = event.mint;
      const coin = coins.get(mint);
      if (coin === undefined || coin.firstPrice === 0) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mult = coin.lastPrice / coin.firstPrice;
      let leg: Leg | null = null;
      if (mult >= MAIN.entryMult && !enteredMain.has(mint)) leg = MAIN;
      else if (mult >= BREADTH.entryMult && !enteredBreadth.has(mint)) leg = BREADTH;
      if (leg === null) continue;
      if (leg === BREADTH && committed >= BREADTH_COMMITTED_CAP) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
      if (candidates.some((candidate) => candidate.mint === mint)) continue;
      candidates.push({ mult, mint, leg });
    }
    candidates.sort((a, b) => b.mult - a.mult || (a.mint < b.mint ? -1 : 1));
    const room = Math.min(
      MAX_POSITIONS - committed,
      MAX_ORDERS_PER_BATCH - orders.length,
    );
    for (const candidate of candidates.slice(0, room)) {
      const curve = state.curves.get(candidate.mint);
      if (curve === undefined || curve.complete) continue;
      const cap = (curve.real_quote_reserves * 90n) / 10000n;
      const stake =
        candidate.leg.stakeLamports < cap ? candidate.leg.stakeLamports : cap;
      if (stake < MIN_BUY_LAMPORTS) continue;
      const coin = coinFor(candidate.mint);
      coin.buySlot = state.slot;
      coin.leg = candidate.leg;
      if (candidate.leg === MAIN) enteredMain.add(candidate.mint);
      else enteredBreadth.add(candidate.mint);
      orders.push({
        side: "buy",
        mint: candidate.mint,
        quote_lamports: stake,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
