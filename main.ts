// Lantern Flow Rider — a deterministic paper-trading bot for the
// clean 6-hour Pump.fun replay. Paper money only; no real funds.
//
// Idea: follow the lanterns, not the fireworks. A young curve whose
// buy flow stays lit — many distinct buyers, buy volume ahead of
// sell volume, price climbing steadily rather than in one vertical
// print — usually keeps a bid for a few more minutes. This bot
// takes many small tickets on exactly that pattern, banks a modest
// gain quickly, and leaves the moment the light flickers: recent
// sell flow swamping buy flow, a 12% loss, or a short time stop.
// Small size and quick exits spread the book over many distinct
// mints, and if the window runs late with too few round trips the
// gates loosen in steps so the guardrail is still met.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Lantern {
  firstPrice: number;
  firstSlot: number;
  lastSlot: number;
  buys: number;
  sells: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  window: { buy: boolean; vol: number }[];
}

interface Ticket {
  entrySlot: number;
  peak: number;
}

const lanterns = new Map<string, Lantern>();
const traded = new Set<string>();
const tickets = new Map<string, Ticket>();
let startSlot = -1;
let seq = 0;

function priceOf(quote: bigint, token: bigint): number {
  return token === 0n ? 0 : Number(quote) / Number(token);
}

function observe(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
    let l = lanterns.get(ev.mint);
    if (!l) {
      l = {
        firstPrice: price, firstSlot: ev.slot, lastSlot: ev.slot,
        buys: 0, sells: 0, buyVol: 0, sellVol: 0, buyers: new Set(), window: [],
      };
      lanterns.set(ev.mint, l);
    }
    const vol = Number(BigInt(ev.quote_amount)) / SOL;
    l.lastSlot = ev.slot;
    if (ev.is_buy) {
      l.buys += 1;
      l.buyVol += vol;
      l.buyers.add(ev.user);
    } else {
      l.sells += 1;
      l.sellVol += vol;
    }
    l.window.push({ buy: ev.is_buy, vol });
    if (l.window.length > 8) l.window.shift();
  }
}

function windowSums(l: Lantern): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const t of l.window) {
    if (t.buy) buy += t.vol;
    else sell += t.vol;
  }
  return { buy, sell };
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') selling.add(p.order.mint);
  for (const [mint, holding] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const ticket = tickets.get(mint) ?? { entrySlot: batch.slot, peak: 1 };
    tickets.set(mint, ticket);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const cost = Number(holding.cost_lamports) / Math.max(1, Number(holding.token_amount));
    const ratio = cost > 0 ? price / cost : 1;
    if (ratio > ticket.peak) ticket.peak = ratio;
    const held = batch.slot - ticket.entrySlot;
    const l = lanterns.get(mint);
    const w = l ? windowSums(l) : { buy: 0, sell: 0 };
    const flicker = l !== undefined && l.window.length >= 6 && w.sell > 3 * Math.max(w.buy, 0.001);
    const done =
      ratio >= 1.26 ||
      (ticket.peak >= 1.18 && ratio <= ticket.peak * 0.9) ||
      ratio <= 0.88 ||
      (flicker && ratio < 1.08) ||
      (held > 1800 && ratio < 1.04) ||
      held > 4500;
    if (done) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2000, client_id: `x${++seq}` });
      tickets.delete(mint);
    }
  }
  return orders;
}

function entries(state: BotState, batch: Batch, room: number): OrderInput[] {
  if (room <= 0) return [];
  const elapsed = startSlot < 0 ? 0 : batch.slot - startSlot;
  const hungry = traded.size < 22 && elapsed > 22000;
  const starving = traded.size < 22 && elapsed > 38000;
  if (elapsed > 50000 && traded.size >= 22) return [];

  const minTrades = starving ? 5 : hungry ? 8 : 11;
  const minBuyers = starving ? 3 : hungry ? 5 : 7;
  const minShare = starving ? 1.1 : hungry ? 1.4 : 2.0;
  const minGain = starving ? 0.99 : hungry ? 1.04 : 1.1;
  const maxGain = starving ? 3.4 : 2.6;

  const candidates: { mint: string; score: number; size: bigint }[] = [];
  for (const [mint, l] of lanterns) {
    if (traded.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (batch.slot - l.lastSlot > 45) continue;
    if (batch.slot - l.firstSlot > 10000) continue;
    if (l.buys + l.sells < minTrades || l.buyers.size < minBuyers) continue;
    if (l.buyVol < minShare * Math.max(l.sellVol, 0.001)) continue;
    const w = windowSums(l);
    if (w.buy <= w.sell) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (!(l.firstPrice > 0)) continue;
    const gain = price / l.firstPrice;
    if (gain < minGain || gain > maxGain) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < 1.2 || realSol > 70) continue;
    const cap = state.maxBuyLamports(mint);
    const wanted = BigInt(Math.floor(0.06 * SOL));
    const size = (cap * 9n) / 10n < wanted ? (cap * 9n) / 10n : wanted;
    if (size < BigInt(Math.floor(0.025 * SOL))) continue;
    if (size + state.txFeeLamports() * 2n > state.freeCashLamports()) continue;
    const score = Math.min(l.buyVol, 15) * (l.buyers.size / 8) * Math.log(Math.max(gain, 1.01));
    candidates.push({ mint, score, size });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  for (const c of candidates.slice(0, Math.min(room, 3))) {
    traded.add(c.mint);
    tickets.set(c.mint, { entrySlot: batch.slot, peak: 1 });
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 1200, client_id: `b${++seq}` });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    observe(batch);
    const out = exits(state, batch);
    if (state.hello.caps.max_open_positions < 1) return out;
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    return [...out, ...entries(state, batch, room)].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
