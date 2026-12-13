// Pump.fun 6h paper-replay bot (agent-fun/replay/v2), Node stdlib only.
//
// Idea, kept deliberately plain so it is a free lottery ticket rather than an
// overfit curve-fit. On the kit's dev window every reactive entry segment
// has negative mean return after the 2-slot fill latency and ~2.5% round-trip
// curve fees (the pilots in the kit all lose too), so the honest play is to
// trade as little as the guardrails allow, at the smallest stake that counts,
// with a skewed exit: cut losers at -30%, let winners run behind a trailing
// exit. Roughly two dozen round trips: a few larger stakes only on the
// least-bad segments (coins near graduation, old survivors still holding
// real reserve), the rest minimum-stake fillers paced across the window so
// the 20-coin bar is met without spraying orders. One attempt per mint, no
// re-entries, no clock, no randomness: the same batch stream always yields
// the same orders, which the harness requires (it runs every entry twice).
//
// Wire protocol: the harness sends one JSON line per message on stdin
// (hello, then a batch per slot, then done) and expects exactly one reply
// line per batch echoing its seq, carrying that slot's orders. Amounts on
// the wire are u64 decimal strings; internally lamports stay in BigInt and
// prices are plain ratios of the curve's virtual reserves.

const LAMPORTS = 1_000_000_000n;

// ---- strategy parameters (SOL amounts in lamports where noted) ----
// Tier A: near graduation. Tier B: old survivor. Tier C: minimum-stake filler.
const TIER_A_MIN_REAL_SOL = 35.0;
const TIER_A_STAKE_LAMPORTS = 200_000_000n; // 0.20 SOL
const TIER_B_MIN_AGE_SLOTS = 8000;
const TIER_B_MIN_REAL_SOL = 3.0;
const TIER_B_STAKE_LAMPORTS = 40_000_000n; // 0.04 SOL
const TIER_C_MIN_REAL_SOL = 1.5;
const TIER_C_STAKE_LAMPORTS = 12_500_000n; // just above the 0.01 SOL round-trip bar
const MAX_BUYS_TOTAL = 26; // over the 20-coin guardrail with room for failed txs
const FILLER_PACE_SLOTS = 2200; // spread fillers across the window
const MAX_PRICE_MULTIPLE = 3.0; // vs the fresh-curve price; do not chase a vertical
const MAX_SELL_SHARE = 0.6; // sell SOL / buy SOL so far, for filler entries
const TAKE_PROFIT = 4.0; // value / cost; effectively let winners run
const STOP_LOSS = 0.7;
const TRAIL_ARM = 1.8; // peak value/cost that arms the trailing exit
const TRAIL_GIVEBACK = 0.65; // sell when value falls to this share of the peak
const MAX_HOLD_SLOTS = 30000;
const DEAD_SLOTS = 6000; // no trade on a held coin for this long = dead
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 3000; // exits must fill even into a falling curve

type Coin = {
  mint: string;
  createdSlot: number | null;
  complete: boolean;
  virtualToken: bigint;
  virtualQuote: bigint;
  realQuote: bigint;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  lastWasBuy: boolean;
  attempted: boolean;
  entrySlot: number; // slot the buy was decided on, -1 when not held by us
  peakRatio: number;
  sellSent: boolean;
};

let hello: any = null;
let firstSlot = -1;
let orderSeq = 0;
let boughtCount = 0;
const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pending = new Map<string, { side: string; mint: string }>();

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      complete: false,
      virtualToken: 0n,
      virtualQuote: 0n,
      realQuote: 0n,
      buys: 0,
      sells: 0,
      buySol: 0,
      sellSol: 0,
      buyers: new Set<string>(),
      lastTradeSlot: -1,
      lastWasBuy: false,
      attempted: false,
      entrySlot: -1,
      peakRatio: 0,
      sellSent: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Spot price in lamports per token unit, as a float ratio of virtual reserves.
function priceOf(c: Coin): number {
  if (c.virtualToken === 0n) return 0;
  return Number(c.virtualQuote) / Number(c.virtualToken);
}

// A fresh curve starts near 30 SOL virtual quote over 1.073e15 token units.
const FRESH_PRICE = 30_000_000_000 / 1_073_000_000_000_000;

function applyEvent(e: any): void {
  const c = coinFor(e.mint);
  if (e.event === 'CreateEvent') {
    c.createdSlot = e.slot;
    c.virtualToken = BigInt(e.virtual_token_reserves);
    c.virtualQuote = BigInt(e.virtual_quote_reserves);
    c.realQuote = 0n;
  } else if (e.event === 'TradeEvent') {
    c.virtualToken = BigInt(e.virtual_token_reserves);
    c.virtualQuote = BigInt(e.virtual_quote_reserves);
    c.realQuote = BigInt(e.real_quote_reserves);
    c.lastTradeSlot = e.slot;
    c.lastWasBuy = !!e.is_buy;
    const sol = Number(BigInt(e.sol_amount)) / 1e9;
    if (e.is_buy) {
      c.buys += 1;
      c.buySol += sol;
      c.buyers.add(e.user);
    } else {
      c.sells += 1;
      c.sellSol += sol;
    }
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function pendingBuyCount(): number {
  let n = 0;
  for (const p of pending.values()) if (p.side === 'buy') n += 1;
  return n;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

// Which tier a coin qualifies for right now: 'A', 'B', 'C', or null.
function tierOf(c: Coin, slot: number): string | null {
  if (c.complete || c.attempted || c.createdSlot === null) return null;
  if (!c.lastWasBuy) return null;
  const real = Number(c.realQuote) / 1e9;
  const age = slot - c.createdSlot;
  if (real >= TIER_A_MIN_REAL_SOL) return 'A';
  if (age >= TIER_B_MIN_AGE_SLOTS && real >= TIER_B_MIN_REAL_SOL) return 'B';
  if (real < TIER_C_MIN_REAL_SOL || age > 3000) return null;
  if (c.buys < 2 || c.buyers.size < 2) return null;
  if (c.buySol <= 0 || c.sellSol > MAX_SELL_SHARE * c.buySol) return null;
  const p = priceOf(c);
  if (p <= 0 || p / FRESH_PRICE > MAX_PRICE_MULTIPLE) return null;
  return 'C';
}

function stakeFor(tier: string): bigint {
  if (tier === 'A') return TIER_A_STAKE_LAMPORTS;
  if (tier === 'B') return TIER_B_STAKE_LAMPORTS;
  return TIER_C_STAKE_LAMPORTS;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const caps = hello.caps;
  const txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);

  for (const f of batch.fills || []) {
    pending.delete(f.client_id);
    const c = coins.get(f.mint);
    if (!c) continue;
    if (f.side === 'buy' && f.status === 'filled') boughtCount += 1;
    if (f.side === 'buy' && f.status === 'failed') c.attempted = false; // one retry after a failed tx
    if (f.side === 'sell' && f.status !== 'filled') c.sellSent = false;
  }
  positions.clear();
  for (const p of batch.account.positions || []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  for (const m of batch.marks || []) {
    const c = coinFor(m.mint);
    c.virtualToken = BigInt(m.virtual_token_reserves);
    c.virtualQuote = BigInt(m.virtual_quote_reserves);
    c.realQuote = BigInt(m.real_quote_reserves);
  }
  const touched: Coin[] = [];
  for (const e of batch.events || []) {
    applyEvent(e);
    if (e.event === 'TradeEvent') touched.push(coinFor(e.mint));
  }

  const orders: any[] = [];
  const maxOrders: number = caps.max_orders_per_batch;

  // Exits first: freeing a slot matters more than opening a new coin.
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    if (!c || c.complete || c.sellSent) continue;
    const value = priceOf(c) * Number(pos.tokens);
    const ratio = pos.cost > 0n ? value / Number(pos.cost) : 0;
    if (ratio > c.peakRatio) c.peakRatio = ratio;
    const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    const dead = c.lastTradeSlot >= 0 && slot - c.lastTradeSlot > DEAD_SLOTS && ratio < 1.05;
    const trailing = c.peakRatio >= TRAIL_ARM && ratio <= c.peakRatio * TRAIL_GIVEBACK;
    if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailing || held >= MAX_HOLD_SLOTS || dead) {
      orderSeq += 1;
      const cid = 'o' + orderSeq;
      orders.push({
        side: 'sell',
        client_id: cid,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(cid, { side: 'sell', mint });
      c.sellSent = true;
    }
  }

  // Entries: tier A/B whenever they appear; tier C fillers only as pacing
  // allows, so the trade count stays near the guardrail instead of spraying
  // every launch. Rank by tier, then real reserve, mint as tie-break.
  const elapsed = slot - firstSlot;
  const seen = new Set<string>();
  const candidates: { c: Coin; tier: string }[] = [];
  for (const c of touched) {
    if (seen.has(c.mint)) continue;
    seen.add(c.mint);
    const tier = tierOf(c, slot);
    if (tier) candidates.push({ c, tier });
  }
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier < b.tier ? -1 : 1;
    if (a.c.realQuote !== b.c.realQuote) return a.c.realQuote > b.c.realQuote ? -1 : 1;
    return a.c.mint < b.c.mint ? -1 : 1;
  });

  let cash = BigInt(batch.account.cash_lamports);
  for (const p of pending.values()) cash -= txFee;
  let slotsFree = caps.max_open_positions - committedCount();
  for (const { c, tier } of candidates) {
    if (orders.length >= maxOrders || slotsFree <= 0) break;
    if (boughtCount + pendingBuyCount() >= MAX_BUYS_TOTAL) break;
    if (tier === 'C') {
      const paced = elapsed >= boughtCount * FILLER_PACE_SLOTS || elapsed > 70000;
      if (!paced || committedCount() > 3) continue;
    }
    // Size cap: buys on one mint in one reply share max_order_bps_of_real_reserve.
    const cap = (c.realQuote * BigInt(caps.max_order_bps_of_real_reserve)) / 10000n;
    const want = stakeFor(tier);
    let stake = cap < want ? cap : want;
    stake = (stake * 98n) / 100n; // stay clear of the cap edge
    if (stake < 11_000_000n) continue; // must clear the 0.01 SOL round-trip bar
    if (cash < stake + txFee) continue;
    orderSeq += 1;
    const cid = 'o' + orderSeq;
    orders.push({
      side: 'buy',
      client_id: cid,
      mint: c.mint,
      quote_lamports: stake.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(cid, { side: 'buy', mint: c.mint });
    c.attempted = true;
    c.entrySlot = slot;
    c.peakRatio = 0;
    c.sellSent = false;
    cash -= stake + txFee;
    slotsFree -= 1;
  }
  return orders;
}

// ---- stdin line pump: one reply per batch, flushed immediately ----
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      hello = msg;
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
