#!/usr/bin/env node
// FOMO AI — market scanner, signal engine, paper trader and backtester.
// Runs on GitHub Actions. It only READS public market data. It never holds keys,
// never connects to a wallet, and never places real trades.
//
// Modes:  node fomo.mjs scan | backtest | test-telegram | reset-paper

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const BACKTEST_FILE = path.join(DATA_DIR, 'backtest.json');
const CFG = JSON.parse(await fs.readFile(path.join(ROOT, 'config.json'), 'utf8'));
const MODE = (process.argv[2] || 'scan').trim();
const HOUR = 3600;
const VERSION = '1.0.0';

const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (x) => (x == null || x === '' || !Number.isFinite(+x) ? null : +x);
const sig = (x, d = 6) => (x == null || !Number.isFinite(x) ? null : Number(Number(x).toPrecision(d)));
const pct = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Number((x * 100).toFixed(d)));
const usd = (x) => (x == null || !Number.isFinite(x) ? null : Number(x.toFixed(4)));
const errors = [];

// ---------------------------------------------------------------- HTTP

async function getJSON(url, { headers = {}, retries = 2, label = url } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'fomo-ai-scanner/1.0', Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(20000),
      });
      if (r.status === 429) { await sleep(5000 * (attempt + 1)); continue; }
      if (r.status === 404) { errors.push(`${label}: not found (404)`); return null; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (attempt === retries) { errors.push(`${label}: ${e.message}`); return null; }
      await sleep(1500 * (attempt + 1));
    }
  }
  errors.push(`${label}: rate limited`);
  return null;
}

let lastGT = 0;
async function gt(pathQuery, label) {
  const wait = lastGT + (CFG.api?.geckoTerminalDelayMs ?? 2300) - Date.now();
  if (wait > 0) await sleep(wait);
  lastGT = Date.now();
  return getJSON(`https://api.geckoterminal.com/api/v2${pathQuery}`, {
    headers: { Accept: 'application/json;version=20230302' },
    label: `GeckoTerminal ${label}`,
  });
}

// ---------------------------------------------------------------- MARKET DATA

function dedupeSort(arr) {
  const m = new Map();
  for (const c of arr) if ([c.o, c.h, c.l, c.c].every(Number.isFinite) && c.c > 0) m.set(c.t, c);
  return [...m.values()].sort((a, b) => a.t - b.t);
}

// Coinbase Exchange public candles (works from US cloud servers, no key).
async function coinbaseCandles(product, pages = 1) {
  const out = [];
  let end = now();
  for (let p = 0; p < pages; p++) {
    const start = end - 299 * HOUR;
    const q = pages > 1 ? `&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}` : '';
    const j = await getJSON(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=3600${q}`, { label: `Coinbase ${product}` });
    if (!Array.isArray(j) || !j.length) break;
    // Coinbase row: [time, low, high, open, close, volume(base units)]
    out.push(...j.map(([t, l, h, o, c, v]) => ({ t, o, h, l, c, v: v * c })));
    end = start;
    if (pages > 1) await sleep(400);
  }
  return dedupeSort(out);
}

async function gtCandles(network, pool, limit = 300) {
  const j = await gt(`/networks/${network}/pools/${pool}/ohlcv/hour?aggregate=1&limit=${limit}&currency=usd`, `OHLCV ${pool.slice(0, 6)}`);
  const list = j?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  return dedupeSort(list.map(([t, o, h, l, c, v]) => ({ t, o: +o, h: +h, l: +l, c: +c, v: +v })));
}

function splitCandles(candles) {
  if (!candles.length) return { closed: [], live: null };
  const last = candles[candles.length - 1];
  const closed = last.t + HOUR > now() ? candles.slice(0, -1) : candles;
  return { closed, live: last };
}

function parsePool(p, network) {
  const a = p?.attributes || {};
  const baseId = p?.relationships?.base_token?.data?.id || '';
  const tokenAddress = baseId.includes('_') ? baseId.slice(baseId.indexOf('_') + 1) : null;
  const name = String(a.name || '?');
  return {
    network,
    poolAddress: a.address,
    name,
    symbol: name.split('/')[0].trim().split(' ')[0].slice(0, 20),
    tokenAddress,
    priceUsd: num(a.base_token_price_usd),
    liquidityUsd: num(a.reserve_in_usd) || 0,
    fdvUsd: num(a.fdv_usd),
    createdAt: a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : null,
    vol: { h1: num(a.volume_usd?.h1) || 0, h24: num(a.volume_usd?.h24) || 0 },
    chg: {
      h1: num(a.price_change_percentage?.h1) || 0,
      h6: num(a.price_change_percentage?.h6) || 0,
      h24: num(a.price_change_percentage?.h24) || 0,
    },
    tx: { h1: a.transactions?.h1 || {}, h24: a.transactions?.h24 || {} },
    lockedLiquidityPct: num(a.locked_liquidity_percentage),
  };
}

async function topPoolForToken(network, token) {
  const j = await gt(`/networks/${network}/tokens/${token}/pools?page=1`, `pools ${token.slice(0, 6)}`);
  const pools = (j?.data || []).map((p) => parsePool(p, network))
    .filter((p) => p.tokenAddress && p.tokenAddress.toLowerCase() === token.toLowerCase());
  pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  return pools[0] || null;
}

async function poolByAddress(network, pool) {
  const j = await gt(`/networks/${network}/pools/${pool}`, `pool ${pool.slice(0, 6)}`);
  return j?.data ? parsePool(j.data, network) : null;
}

async function trendingPools(network) {
  const j = await gt(`/networks/${network}/trending_pools?page=1`, `trending ${network}`);
  return (j?.data || []).map((p) => parsePool(p, network));
}

// ---------------------------------------------------------------- SECURITY

const GOPLUS_CHAIN = { eth: '1', bsc: '56', base: '8453' };

async function securityCheck(network, token, cache) {
  const key = `${network}:${token}`;
  const hit = cache[key];
  if (hit && now() - hit.checkedAt < (CFG.security.cacheHours ?? 6) * HOUR) return hit;
  let res;
  if (network === 'solana') res = await rugcheck(token);
  else if (GOPLUS_CHAIN[network]) res = await goplus(network, token);
  else res = { status: 'unverified', fatal: [], warn: [], source: 'none', note: `No free security scanner set up for ${network}` };
  res.checkedAt = now();
  if (res.status !== 'error') cache[key] = res;
  return res;
}

async function rugcheck(mint) {
  const j = await getJSON(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`, { label: `RugCheck ${mint.slice(0, 6)}` });
  if (!j) return { status: 'error', fatal: [], warn: [], source: 'RugCheck' };
  const ignore = new Set((CFG.security.ignoreRiskNames || []).map((s) => s.toLowerCase()));
  const fatal = [], warn = [];
  for (const r of j.risks || []) {
    if (ignore.has(String(r.name || '').toLowerCase())) continue;
    const label = `${r.name}${r.value ? ` (${r.value})` : ''}`;
    if (r.level === 'danger') fatal.push(label);
    else if (r.level === 'warn') warn.push(label);
  }
  return {
    status: fatal.length ? 'fail' : warn.length ? 'warn' : 'pass',
    fatal, warn, source: 'RugCheck', score: num(j.score_normalised ?? j.score), buyTax: 0, sellTax: 0,
  };
}

async function goplus(network, token) {
  const j = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/${GOPLUS_CHAIN[network]}?contract_addresses=${token}`, { label: `GoPlus ${token.slice(0, 8)}` });
  if (!j) return { status: 'error', fatal: [], warn: [], source: 'GoPlus' };
  const d = j.result?.[token.toLowerCase()];
  if (!d || !Object.keys(d).length) return { status: 'unverified', fatal: [], warn: [], source: 'GoPlus', note: 'Token not indexed by GoPlus yet' };
  const yes = (k) => String(d[k]) === '1';
  const fatal = [], warn = [];
  if (yes('is_honeypot')) fatal.push('Honeypot: tokens cannot be sold');
  if (yes('cannot_sell_all')) fatal.push('Cannot sell full balance');
  if (yes('cannot_buy')) fatal.push('Buying disabled');
  if (yes('owner_change_balance')) fatal.push('Owner can change balances');
  if (yes('hidden_owner')) fatal.push('Hidden owner');
  if (yes('selfdestruct')) fatal.push('Contract can self-destruct');
  if (yes('transfer_pausable')) fatal.push('Owner can pause transfers');
  if (String(d.is_open_source) === '0') fatal.push('Contract source code not verified');
  const buyTax = num(d.buy_tax) || 0, sellTax = num(d.sell_tax) || 0;
  const maxTax = (CFG.security.maxTaxPct ?? 5) / 100;
  if (buyTax > maxTax || sellTax > maxTax) fatal.push(`High token tax (buy ${(buyTax * 100).toFixed(1)}%, sell ${(sellTax * 100).toFixed(1)}%)`);
  else if (buyTax > 0 || sellTax > 0) warn.push(`Token tax (buy ${(buyTax * 100).toFixed(1)}%, sell ${(sellTax * 100).toFixed(1)}%)`);
  if (yes('is_mintable')) warn.push('Owner can mint new tokens');
  if (yes('is_blacklisted')) warn.push('Contract has a blacklist');
  if (yes('slippage_modifiable')) warn.push('Owner can change the tax');
  if (yes('is_proxy')) warn.push('Upgradeable proxy contract');
  const holders = Array.isArray(d.holders) ? d.holders : [];
  const top10 = holders.filter((h) => +h.is_contract !== 1 && +h.is_locked !== 1).slice(0, 10).reduce((s, h) => s + (num(h.percent) || 0), 0);
  if (top10 > (CFG.security.maxTop10HolderPct ?? 35) / 100) warn.push(`Top 10 wallets hold ${(top10 * 100).toFixed(0)}% of supply`);
  const lp = Array.isArray(d.lp_holders) ? d.lp_holders : [];
  const lpLocked = lp.filter((h) => +h.is_locked === 1).reduce((s, h) => s + (num(h.percent) || 0), 0);
  if (lp.length && lpLocked < 0.5) warn.push(`Only ${(lpLocked * 100).toFixed(0)}% of liquidity is locked`);
  return { status: fatal.length ? 'fail' : warn.length ? 'warn' : 'pass', fatal, warn, source: 'GoPlus', buyTax, sellTax };
}

// ---------------------------------------------------------------- INDICATORS

function ema(v, p) {
  const out = new Array(v.length).fill(null);
  if (v.length < p) return out;
  let e = 0;
  for (let i = 0; i < p; i++) e += v[i];
  e /= p;
  out[p - 1] = e;
  const k = 2 / (p + 1);
  for (let i = p; i < v.length; i++) { e = v[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

function emaSparse(v, p) {
  const start = v.findIndex((x) => x != null);
  if (start < 0) return v.map(() => null);
  return [...new Array(start).fill(null), ...ema(v.slice(start), p)];
}

function rsi(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (c.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

function atr(cs, p = 14) {
  const out = new Array(cs.length).fill(null);
  if (cs.length < p) return out;
  const tr = cs.map((c, i) => (i === 0 ? c.h - c.l : Math.max(c.h - c.l, Math.abs(c.h - cs[i - 1].c), Math.abs(c.l - cs[i - 1].c))));
  let a = 0;
  for (let i = 0; i < p; i++) a += tr[i];
  a /= p;
  out[p - 1] = a;
  for (let i = p; i < cs.length; i++) { a = (a * (p - 1) + tr[i]) / p; out[i] = a; }
  return out;
}

function indicators(cs) {
  const c = cs.map((x) => x.c);
  const e12 = ema(c, 12), e26 = ema(c, 26);
  const macdLine = c.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null));
  const macdSignal = emaSparse(macdLine, 9);
  const hist = macdLine.map((x, i) => (x != null && macdSignal[i] != null ? x - macdSignal[i] : null));
  return { e9: ema(c, 9), e21: ema(c, 21), e40: ema(c, 40), e200: ema(c, 200), rsi: rsi(c), macdLine, macdSignal, hist, atr: atr(cs) };
}

// ---------------------------------------------------------------- SIGNAL ENGINE

// Pure technical evaluation at candle i (uses only data up to i: no look-ahead).
function evaluateTech(cs, ind, i, isMeme) {
  const S = CFG.strategy;
  if (i < 201) return { signal: 'NODATA' };
  const c = cs[i].c;
  const e9 = ind.e9[i], e21 = ind.e21[i], e40 = ind.e40[i], e200 = ind.e200[i];
  const r = ind.rsi[i], h = ind.hist[i], hp = ind.hist[i - 1], a = ind.atr[i];
  if ([e9, e21, e40, e200, r, h, hp, a].some((x) => x == null) || a <= 0) return { signal: 'NODATA' };

  let volAvg = 0;
  for (let k = i - 20; k < i; k++) volAvg += cs[k].v;
  volAvg /= 20;
  const volRatio = volAvg > 0 ? cs[i].v / volAvg : 1;
  const roc12 = c / cs[i - 12].c - 1;

  const trendUp = c > e200 && e21 > e40;
  const trendDown = c < e200 && e21 < e40;
  const stack = e9 > e21 && e21 > e40;
  let crossUp = false;
  for (let k = i - S.crossLookback + 1; k <= i; k++) {
    if (ind.e9[k - 1] != null && ind.e9[k - 1] <= ind.e21[k - 1] && ind.e9[k] > ind.e21[k]) crossUp = true;
  }
  const recentLow = Math.min(cs[i].l, cs[i - 1].l, cs[i - 2].l);
  const pullback = recentLow <= e21 + S.pullbackAtr * a && c > e21;
  const momentum = h > 0 && h > hp;
  const rsiOk = r >= S.rsiBuyMin && r <= S.rsiBuyMax;
  const volOk = volRatio >= (isMeme ? S.minVolRatioMeme : S.minVolRatioMajor);
  const extension = (c - e21) / a;
  const extended = extension > S.maxExtensionAtr;

  const checks = [
    { ok: c > e200, w: 15, text: c > e200 ? 'Price is above the 200 EMA (long-term uptrend)' : 'Price is below the 200 EMA (long-term downtrend)' },
    { ok: e21 > e40, w: 10, text: e21 > e40 ? '21 EMA is above the 40 EMA (medium-term trend up)' : '21 EMA is below the 40 EMA (medium-term trend down)' },
    { ok: stack, w: 15, text: stack ? 'EMAs stacked bullish: 9 > 21 > 40' : 'EMAs not stacked bullish (needs 9 > 21 > 40)' },
    { ok: crossUp || pullback, w: 15, text: crossUp ? '9 EMA just crossed above the 21 EMA (fresh entry trigger)' : pullback ? 'Price pulled back to the 21 EMA and held (entry trigger)' : 'No entry trigger (no 9/21 cross, no pullback to the 21 EMA)' },
    { ok: momentum, w: 15, text: momentum ? 'MACD histogram positive and rising (momentum building)' : 'MACD momentum is not rising' },
    { ok: rsiOk, w: 10, text: `RSI ${r.toFixed(0)} ${rsiOk ? `is in the healthy ${S.rsiBuyMin}-${S.rsiBuyMax} zone` : r > S.rsiBuyMax ? 'is overheated' : 'shows weak demand'}` },
    { ok: volOk, w: 10, text: `Volume is ${volRatio.toFixed(1)}x its 20-hour average${volOk ? ' (participation confirms the move)' : ' (not enough participation)'}` },
    { ok: roc12 > 0, w: 5, text: `12-hour momentum ${(roc12 * 100).toFixed(1)}%` },
    { ok: !extended, w: 5, text: extended ? `Price is stretched ${extension.toFixed(1)} ATR above the 21 EMA (chasing risk)` : 'Price is not overextended' },
  ];
  const score = checks.reduce((s, k) => s + (k.ok ? k.w : 0), 0);

  const buyCore = trendUp && (crossUp || pullback) && momentum && rsiOk && !extended;
  const sellReasons = [];
  if (c < e40 && e9 < e21 && h < 0) sellReasons.push('Price lost the 40 EMA with 9 < 21 and negative MACD');
  if (trendDown && h < 0) sellReasons.push('Downtrend: below the 200 EMA with 21 < 40 and negative MACD');
  if (r > S.rsiExit && h < hp) sellReasons.push(`RSI ${r.toFixed(0)} overbought and momentum fading`);

  let signal = 'HOLD';
  if (buyCore && score >= S.minBuyScore) signal = 'BUY';
  else if (sellReasons.length) signal = 'SELL';

  return {
    signal, score, checks, sellReasons, trendUp, trendDown,
    values: { price: c, e9, e21, e40, e200, rsi: r, hist: h, histPrev: hp, atr: a, volRatio, roc12 },
  };
}

function tradeLevels(cs, ind, i, entry) {
  const S = CFG.strategy;
  const a = ind.atr[i];
  let swingLow = Infinity;
  for (let k = Math.max(0, i - S.swingLookback + 1); k <= i; k++) swingLow = Math.min(swingLow, cs[k].l);
  let stop = Math.min(swingLow - 0.25 * a, entry - S.stopAtrMult * a);
  stop = Math.max(stop, entry - S.maxStopAtrMult * a);
  if (!(stop > 0) || entry - stop < 0.3 * a) return null;
  const R = entry - stop;
  return { entry, stop, tp1: entry + S.tp1R * R, tp2: entry + S.tp2R * R, entryZoneLow: Math.max(stop + 0.3 * a, Math.min(entry, ind.e9[i])) };
}

// ---------------------------------------------------------------- COSTS & SIZING

function feePerSide(notional) {
  return Math.max((CFG.fees.tradingFeePct / 100) * notional, CFG.fees.minFeeUsd);
}

function slippagePct(kind, liquidityUsd, positionUsd) {
  const base = (kind === 'meme' ? CFG.fees.baseSlippagePctMeme : CFG.fees.baseSlippagePctMajor) / 100;
  // Constant-product AMM approximation: impact ≈ trade / (pool side depth)
  const impact = kind === 'meme' && liquidityUsd > 0 ? positionUsd / (liquidityUsd / 2) : 0;
  return base + impact;
}

function costModel({ kind, network, liquidityUsd, buyTax = 0, sellTax = 0 }, positionUsd) {
  const fee = feePerSide(positionUsd);
  const net = CFG.fees.networkFeeUsd?.[kind === 'meme' ? network : 'major'] ?? 0;
  const slip = slippagePct(kind, liquidityUsd, positionUsd);
  const roundTrip = 2 * fee + 2 * net + positionUsd * (2 * slip + buyTax + sellTax);
  return { feePerSide: fee, networkFee: net, slippagePct: slip, roundTrip };
}

function evaluatePlan(asset, lv, equity) {
  const R = CFG.risk;
  const positionUsd = equity * (R.maxPositionPct / 100);
  const cost = costModel(asset, positionUsd);
  const stopPct = (lv.entry - lv.stop) / lv.entry;
  const tp1Pct = (lv.tp1 - lv.entry) / lv.entry;
  const lossAtStop = positionUsd * stopPct + cost.roundTrip;
  const gainAtTp1 = positionUsd * tp1Pct - cost.roundTrip;
  const netRR = lossAtStop > 0 ? gainAtTp1 / lossAtStop : 0;
  const maxLoss = equity * (R.maxLossPerTradePct / 100);
  const problems = [];
  if (positionUsd < R.minTradeUsd) problems.push(`Position $${positionUsd.toFixed(2)} is below the $${R.minTradeUsd} minimum`);
  if (gainAtTp1 <= 0) problems.push(`Costs ($${cost.roundTrip.toFixed(2)}) are larger than the profit at target 1`);
  else if (netRR < R.minNetRR) problems.push(`Reward:risk after costs is ${netRR.toFixed(2)} (needs ${R.minNetRR})`);
  if (lossAtStop > maxLoss) problems.push(`A stop-out would lose $${lossAtStop.toFixed(2)} (limit $${maxLoss.toFixed(2)}, ${R.maxLossPerTradePct}% of balance)`);
  return {
    positionUsd, cost, stopPct, tp1Pct, lossAtStop, gainAtTp1, netRR, maxLoss,
    breakEvenPct: cost.roundTrip / positionUsd, viable: problems.length === 0, problems,
  };
}

function viableAtEquity(asset, lv) {
  for (const eq of [50, 100, 250, 500, 1000, 2500, 5000, 10000]) if (evaluatePlan(asset, lv, eq).viable) return eq;
  return null;
}

// ---------------------------------------------------------------- MANIPULATION / RUG HEURISTICS

function marketFlags(pool, closed) {
  const F = CFG.filters;
  const fatal = [], warn = [];
  if (!pool) return { fatal, warn };
  const ageH = pool.createdAt ? (now() - pool.createdAt) / HOUR : null;
  if (ageH != null && ageH < F.minPoolAgeHours) fatal.push(`Pool is only ${ageH.toFixed(0)}h old (minimum ${F.minPoolAgeHours}h)`);
  if (pool.liquidityUsd < F.minLiquidityUsd) fatal.push(`Liquidity $${Math.round(pool.liquidityUsd).toLocaleString('en-US')} is below $${F.minLiquidityUsd.toLocaleString('en-US')}`);
  const vl = pool.liquidityUsd > 0 ? pool.vol.h24 / pool.liquidityUsd : 0;
  if (vl > F.maxVolToLiquidity * 3) fatal.push(`24h volume is ${vl.toFixed(0)}x liquidity (likely wash trading or a pump)`);
  else if (vl > F.maxVolToLiquidity) warn.push(`24h volume is ${vl.toFixed(1)}x liquidity (unusually churny)`);
  if (pool.chg.h1 > F.pumpH1Pct) fatal.push(`Up ${pool.chg.h1.toFixed(0)}% in 1 hour (pump in progress, don't chase)`);
  if (pool.chg.h24 > F.pumpH24Pct) fatal.push(`Up ${pool.chg.h24.toFixed(0)}% in 24 hours (pump risk)`);
  if (pool.chg.h24 < F.dumpH24Pct) fatal.push(`Down ${Math.abs(pool.chg.h24).toFixed(0)}% in 24 hours (possible dump or rug)`);
  const b1 = +pool.tx.h1.buys || 0, br1 = +pool.tx.h1.buyers || 0;
  if (b1 >= 50 && br1 > 0 && br1 / b1 < 0.15) warn.push(`${b1} buys in 1h from only ${br1} wallets (bot or wash activity)`);
  const b24 = +pool.tx.h24.buys || 0, s24 = +pool.tx.h24.sells || 0;
  if (b24 > 30 && s24 === 0) fatal.push('Many buys but zero sells in 24h (possible honeypot)');
  if (pool.fdvUsd && pool.liquidityUsd > 0 && pool.fdvUsd / pool.liquidityUsd > F.maxFdvToLiquidity) warn.push(`Valuation is ${(pool.fdvUsd / pool.liquidityUsd).toFixed(0)}x liquidity (thin exit liquidity)`);
  if (pool.lockedLiquidityPct != null && pool.lockedLiquidityPct < 50) warn.push(`Only ${pool.lockedLiquidityPct.toFixed(0)}% of pool liquidity is locked`);
  if (closed?.length > 30) {
    const last24 = closed.slice(-24);
    const spiky = last24.filter((c) => c.l > 0 && (c.h - c.l) / c.l > 0.5).length;
    if (spiky) warn.push(`${spiky} hourly candle(s) moved more than 50% in the last day`);
    const prev = closed.slice(-48, -24);
    const avgV = prev.reduce((s, c) => s + c.v, 0) / Math.max(1, prev.length);
    const spike = last24.find((c) => avgV > 0 && c.v > 6 * avgV && Math.abs(c.c / c.o - 1) > 0.15);
    if (spike) warn.push('Volume spiked over 6x with a 15%+ candle (pump-and-dump pattern)');
  }
  return { fatal, warn };
}

function riskScore({ kind, atrPct, liquidityUsd, ageHours, security, flags }) {
  const comp = {};
  comp.volatility = Math.min(30, (atrPct || 0) * 100 * 3);
  if (kind === 'major') comp.liquidity = 0;
  else comp.liquidity = liquidityUsd < 100e3 ? 20 : liquidityUsd < 250e3 ? 12 : liquidityUsd < 1e6 ? 6 : 2;
  comp.security = security?.status === 'fail' ? 100 : kind === 'meme' && security?.status !== 'pass' && security?.status !== 'warn' ? 20 : Math.min(25, (security?.warn?.length || 0) * 8);
  comp.manipulation = (flags?.fatal?.length ? 40 : 0) + Math.min(25, (flags?.warn?.length || 0) * 10);
  comp.age = kind === 'major' || ageHours == null ? 0 : ageHours < 72 ? 10 : ageHours < 24 * 7 ? 5 : 0;
  comp.memeBase = kind === 'meme' ? 10 : 0;
  const score = Math.max(0, Math.min(100, Math.round(Object.values(comp).reduce((s, v) => s + v, 0))));
  const label = score < 30 ? 'Low' : score < 55 ? 'Moderate' : score < 75 ? 'High' : 'Extreme';
  for (const k in comp) comp[k] = Math.round(comp[k]);
  return { score, label, components: comp };
}

// ---------------------------------------------------------------- ANALYSIS

async function analyzeAsset(a, state, equity) {
  let candles = [];
  if (a.kind === 'major') candles = await coinbaseCandles(a.product);
  else candles = await gtCandles(a.network, a.pool.poolAddress);
  const { closed, live } = splitCandles(candles);
  const price = a.kind === 'meme' && a.pool?.priceUsd ? a.pool.priceUsd : live?.c ?? null;
  if (!price) {
    errors.push(`${a.symbol}: no price data`);
    return null;
  }

  let security = null;
  if (a.kind === 'meme' && a.pool.tokenAddress) security = await securityCheck(a.network, a.pool.tokenAddress, state.securityCache);
  const flags = a.kind === 'meme' ? marketFlags(a.pool, closed) : { fatal: [], warn: [] };
  const ind = indicators(closed);
  const i = closed.length - 1;
  const tech = evaluateTech(closed, ind, i, a.kind === 'meme');
  const atrNow = ind.atr[i];
  const atrPct = atrNow && closed[i] ? atrNow / closed[i].c : null;

  const t24 = closed.length > 24 ? closed[closed.length - 24].c : null;
  const change24h = a.kind === 'meme' ? a.pool.chg.h24 / 100 : t24 ? price / t24 - 1 : null;
  const liquidityUsd = a.kind === 'meme' ? a.pool.liquidityUsd : null;
  const ageHours = a.kind === 'meme' && a.pool.createdAt ? (now() - a.pool.createdAt) / HOUR : null;
  const risk = riskScore({ kind: a.kind, atrPct, liquidityUsd, ageHours, security, flags });

  const rec = {
    key: a.key, symbol: a.symbol, name: a.kind === 'meme' ? a.pool.name : a.product, kind: a.kind, source: a.source,
    network: a.network || null, tokenAddress: a.pool?.tokenAddress || null, poolAddress: a.pool?.poolAddress || null, product: a.product || null,
    dataSource: a.kind === 'major' ? 'Coinbase Exchange' : 'GeckoTerminal',
    chartUrl: a.kind === 'meme' ? `https://www.geckoterminal.com/${a.network}/pools/${a.pool.poolAddress}` : null,
    dexChain: a.kind === 'meme' ? ({ eth: 'ethereum' }[a.network] || a.network) : null,
    price: sig(price), change24h: pct(change24h), liquidityUsd: usd(liquidityUsd), volume24h: usd(a.kind === 'meme' ? a.pool.vol.h24 : closed.slice(-24).reduce((s, c) => s + c.v, 0)),
    ageHours: ageHours != null ? Math.round(ageHours) : null,
    candles: closed.length, lastCandleAt: closed[i]?.t ?? null,
    indicators: tech.values ? {
      ema9: sig(tech.values.e9), ema21: sig(tech.values.e21), ema40: sig(tech.values.e40), ema200: sig(tech.values.e200),
      rsi: Number(tech.values.rsi.toFixed(1)), macdHist: sig(tech.values.hist, 4), atrPct: pct(atrPct), volRatio: Number(tech.values.volRatio.toFixed(2)), roc12: pct(tech.values.roc12),
    } : null,
    score: tech.score ?? null, checks: tech.checks || [], security, flags, risk,
    sparkline: closed.slice(-48).map((c) => sig(c.c, 5)),
    signal: 'HOLD', reasons: [], plan: null,
  };

  // Resolve final signal: safety first, then technicals, then costs.
  const sec = security?.status;
  if (sec === 'fail' || flags.fatal.length) {
    rec.signal = 'AVOID';
    rec.reasons.push(...flags.fatal, ...(security?.fatal || []).map((x) => `Contract risk: ${x}`));
  } else if (a.kind === 'meme' && (sec === 'unverified' || sec === 'error') && CFG.security.avoidUnverified) {
    rec.signal = 'AVOID';
    rec.reasons.push(sec === 'error' ? 'Safety scanner was unreachable, so the contract could not be checked this run' : `Contract safety could not be verified${security?.note ? ` (${security.note})` : ''}`);
  } else if (tech.signal === 'NODATA') {
    rec.signal = a.kind === 'meme' ? 'AVOID' : 'HOLD';
    rec.reasons.push(`Not enough price history (${closed.length} hourly candles; the 200 EMA needs at least 202)`);
  } else {
    rec.signal = tech.signal;
    if (tech.signal === 'SELL') rec.reasons.push(...tech.sellReasons);
    if (tech.signal === 'HOLD') rec.reasons.push(tech.trendDown ? 'Trend is down; waiting for a reversal' : tech.trendUp ? 'Trend is up but there is no clean entry trigger yet' : 'No clear trend; standing aside');
    if (tech.signal === 'BUY') {
      if (risk.score > CFG.risk.maxRiskScoreForBuy) {
        rec.signal = 'HOLD';
        rec.reasons.push(`Setup looks good but the risk score ${risk.score} is above your limit of ${CFG.risk.maxRiskScoreForBuy}`);
      } else {
        const lv = tradeLevels(closed, ind, i, price);
        if (!lv) { rec.signal = 'HOLD'; rec.reasons.push('Could not place a sensible stop below the current price'); }
        else {
          const costInput = { kind: a.kind, network: a.network, liquidityUsd: liquidityUsd || 0, buyTax: security?.buyTax || 0, sellTax: security?.sellTax || 0 };
          const p = evaluatePlan(costInput, lv, equity);
          rec.plan = {
            entry: sig(lv.entry), entryZoneLow: sig(lv.entryZoneLow), stop: sig(lv.stop), tp1: sig(lv.tp1), tp2: sig(lv.tp2),
            stopPct: pct(p.stopPct), tp1Pct: pct(p.tp1Pct), tp2Pct: pct((lv.tp2 - lv.entry) / lv.entry),
            positionUsd: usd(p.positionUsd), roundTripCostUsd: usd(p.cost.roundTrip), feePerSideUsd: usd(p.cost.feePerSide),
            slippagePct: pct(p.cost.slippagePct), breakEvenPct: pct(p.breakEvenPct), lossAtStopUsd: usd(p.lossAtStop), gainAtTp1Usd: usd(p.gainAtTp1),
            netRR: Number(p.netRR.toFixed(2)), viable: p.viable, problems: p.problems,
            viableAtEquity: p.viable ? null : viableAtEquity(costInput, lv), equityUsed: usd(equity),
          };
          rec.reasons.push(`Trend-following entry, technical score ${tech.score}/100`);
          if (!p.viable) rec.reasons.push(`Not worth taking at your balance: ${p.problems.join('; ')}`);
        }
      }
    }
  }
  if (flags.warn.length) rec.reasons.push(...flags.warn.map((w) => `Caution: ${w}`));
  if (security?.warn?.length) rec.reasons.push(...security.warn.map((w) => `Contract caution: ${w}`));
  rec._closed = closed; // internal, stripped before saving
  return rec;
}

function cheapAvoidRecord(pool, reasons) {
  return {
    key: `${pool.network}:${pool.poolAddress}`, symbol: pool.symbol, name: pool.name, kind: 'meme', source: 'trending',
    network: pool.network, tokenAddress: pool.tokenAddress, poolAddress: pool.poolAddress, dataSource: 'GeckoTerminal',
    chartUrl: `https://www.geckoterminal.com/${pool.network}/pools/${pool.poolAddress}`, dexChain: { eth: 'ethereum' }[pool.network] || pool.network,
    price: sig(pool.priceUsd), change24h: Number(pool.chg.h24.toFixed(2)), liquidityUsd: usd(pool.liquidityUsd), volume24h: usd(pool.vol.h24),
    ageHours: pool.createdAt ? Math.round((now() - pool.createdAt) / HOUR) : null,
    signal: 'AVOID', reasons, flags: { fatal: reasons, warn: [] }, security: null, checks: [], indicators: null, plan: null, sparkline: [],
    risk: { score: 90, label: 'Extreme', components: { prefilter: 90 } }, screenedOnly: true,
  };
}

// ---------------------------------------------------------------- STATE

function freshPaper() {
  const start = CFG.risk.startingBalanceUsd;
  return { startingBalance: start, cash: start, positions: [], history: [], equityCurve: [{ t: now(), equity: start }], peakEquity: start, cooldowns: {}, createdAt: now() };
}

async function loadState() {
  try {
    const s = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
    s.paper ||= freshPaper();
    s.securityCache ||= {};
    s.lastSignals ||= {};
    s.alertLog ||= [];
    return s;
  } catch {
    return { paper: freshPaper(), securityCache: {}, lastSignals: {}, alertLog: [] };
  }
}

async function saveJSON(file, obj) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(file, JSON.stringify(obj, null, 1));
  await fs.writeFile(path.join(ROOT, '.nojekyll'), '');
}

// ---------------------------------------------------------------- PAPER TRADING (SIMULATED)

function paperEquity(paper, priceOf) {
  return paper.cash + paper.positions.reduce((s, p) => s + p.qty * (priceOf(p.key) ?? p.lastPrice ?? p.entryPrice), 0);
}

function paperClose(paper, pos, price, reason, kind, liq, events) {
  const slip = slippagePct(kind, liq || 0, pos.qty * price);
  const fill = price * (1 - slip);
  const gross = pos.qty * fill;
  const fee = feePerSide(gross);
  const net = CFG.fees.networkFeeUsd?.[kind === 'meme' ? pos.network : 'major'] ?? 0;
  const proceeds = gross - fee - net;
  paper.cash += proceeds;
  const pnl = proceeds - pos.costUsd;
  const trade = {
    id: pos.id, key: pos.key, symbol: pos.symbol, openedAt: pos.openedAt, closedAt: now(), entryPrice: pos.entryPrice, exitPrice: sig(fill),
    costUsd: usd(pos.costUsd), proceedsUsd: usd(proceeds), pnlUsd: usd(pnl), pnlPct: pct(pnl / pos.costUsd), feesUsd: usd(pos.feesUsd + fee + net), reason, simulated: true,
  };
  paper.history.unshift(trade);
  paper.history = paper.history.slice(0, 200);
  paper.positions = paper.positions.filter((p) => p.id !== pos.id);
  if (pnl < 0) paper.cooldowns[pos.key] = now() + CFG.risk.cooldownHoursAfterLoss * HOUR;
  events.push({ type: 'paper-close', trade });
}

function managePaper(state, recs, events) {
  const paper = state.paper;
  const byKey = Object.fromEntries(recs.map((r) => [r.key, r]));
  for (const pos of [...paper.positions]) {
    const r = byKey[pos.key];
    if (!r) continue;
    pos.lastPrice = r.price;
    // Walk candles since the last check; assume the stop is hit first if both levels are touched in one candle (conservative).
    const newCandles = (r._closed || []).filter((c) => c.t >= pos.lastCheckedCandle);
    let done = false;
    for (const c of newCandles) {
      if (c.l <= pos.stop) { paperClose(paper, pos, pos.stop, 'Stop loss hit', r.kind, r.liquidityUsd, events); done = true; break; }
      if (c.h >= pos.tp1) { paperClose(paper, pos, pos.tp1, 'Target 1 hit', r.kind, r.liquidityUsd, events); done = true; break; }
    }
    if (done) continue;
    if (newCandles.length) pos.lastCheckedCandle = newCandles[newCandles.length - 1].t + HOUR;
    if (r.price <= pos.stop) paperClose(paper, pos, r.price, 'Stop loss hit', r.kind, r.liquidityUsd, events);
    else if (r.price >= pos.tp1) paperClose(paper, pos, r.price, 'Target 1 hit', r.kind, r.liquidityUsd, events);
    else if (r.signal === 'SELL' || r.signal === 'AVOID') paperClose(paper, pos, r.price, `${r.signal} signal`, r.kind, r.liquidityUsd, events);
    else if (now() - pos.openedAt > CFG.risk.maxHoldHours * HOUR) paperClose(paper, pos, r.price, 'Time limit reached', r.kind, r.liquidityUsd, events);
  }

  const priceOf = (k) => byKey[k]?.price;
  const equity = paperEquity(paper, priceOf);
  paper.peakEquity = Math.max(paper.peakEquity, equity);
  const dd = paper.peakEquity > 0 ? 1 - equity / paper.peakEquity : 0;
  paper.paused = dd * 100 >= CFG.risk.pauseAfterDrawdownPct;
  paper.pauseReason = paper.paused ? `Paused: balance is ${(dd * 100).toFixed(1)}% below its peak (limit ${CFG.risk.pauseAfterDrawdownPct}%)` : null;

  if (!paper.paused) {
    const candidates = recs.filter((r) => r.signal === 'BUY' && r.plan?.viable && !paper.positions.some((p) => p.key === r.key) && !(paper.cooldowns[r.key] > now()))
      .sort((a, b) => b.plan.netRR - a.plan.netRR);
    for (const r of candidates) {
      if (paper.positions.length >= CFG.risk.maxOpenPositions) break;
      const posUsd = equity * (CFG.risk.maxPositionPct / 100);
      const fee = feePerSide(posUsd);
      const net = CFG.fees.networkFeeUsd?.[r.kind === 'meme' ? r.network : 'major'] ?? 0;
      if (paper.cash < posUsd + fee + net) continue;
      const fill = r.price * (1 + slippagePct(r.kind, r.liquidityUsd || 0, posUsd));
      const pos = {
        id: `${r.key}:${now()}`, key: r.key, symbol: r.symbol, kind: r.kind, network: r.network, poolAddress: r.poolAddress, product: r.product, tokenAddress: r.tokenAddress,
        openedAt: now(), entryPrice: sig(fill), qty: posUsd / fill, stop: r.plan.stop, tp1: r.plan.tp1, tp2: r.plan.tp2,
        costUsd: posUsd + fee + net, feesUsd: fee + net, lastPrice: r.price, lastCheckedCandle: now(), simulated: true,
      };
      paper.cash -= pos.costUsd;
      paper.positions.push(pos);
      events.push({ type: 'paper-open', pos });
    }
  }
  const finalEq = paperEquity(paper, priceOf);
  paper.equity = usd(finalEq);
  paper.pnlUsd = usd(finalEq - paper.startingBalance);
  paper.pnlPct = pct(finalEq / paper.startingBalance - 1);
  const closed = paper.history.length;
  paper.stats = {
    trades: closed,
    wins: paper.history.filter((t) => t.pnlUsd > 0).length,
    feesPaid: usd(paper.history.reduce((s, t) => s + (t.feesUsd || 0), 0)),
  };
  const lastPoint = paper.equityCurve[paper.equityCurve.length - 1];
  if (!lastPoint || now() - lastPoint.t >= HOUR || events.some((e) => e.type.startsWith('paper'))) {
    paper.equityCurve.push({ t: now(), equity: usd(finalEq) });
    paper.equityCurve = paper.equityCurve.slice(-24 * 60);
  }
}

// ---------------------------------------------------------------- TELEGRAM

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fp = (p) => (p == null ? '—' : p >= 1 ? `$${p.toLocaleString('en-US', { maximumFractionDigits: 4 })}` : `$${Number(p).toPrecision(4)}`);

function dashboardUrl() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) return null;
  const [owner, name] = repo.split('/');
  return name.toLowerCase() === `${owner.toLowerCase()}.github.io` ? `https://${owner}.github.io/` : `https://${owner}.github.io/${name}/`;
}

async function telegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return { ok: false, reason: 'Telegram secrets not set' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) errors.push(`Telegram: ${j.description || r.status}`);
    return j;
  } catch (e) {
    errors.push(`Telegram: ${e.message}`);
    return { ok: false };
  }
}

function signalMessage(r) {
  const icon = { BUY: '🟢', SELL: '🔴', AVOID: '⛔', HOLD: '🟡' }[r.signal];
  const lines = [`${icon} <b>${r.signal}: ${esc(r.symbol)}</b> ${r.network ? `(${esc(r.network)})` : ''}`, `Price ${fp(r.price)} · Risk ${r.risk.score}/100 (${r.risk.label}) · LIVE data`];
  if (r.plan) {
    const p = r.plan;
    lines.push(`Entry ${fp(p.entryZoneLow)}–${fp(p.entry)}`, `Stop ${fp(p.stop)} (−${p.stopPct}%)`, `Target 1 ${fp(p.tp1)} (+${p.tp1Pct}%) · Target 2 ${fp(p.tp2)} (+${p.tp2Pct}%)`,
      `Size $${p.positionUsd.toFixed(2)} · costs $${p.roundTripCostUsd.toFixed(2)} round trip (${p.breakEvenPct}% to break even)`, `Reward:risk after costs ${p.netRR}`);
    if (!p.viable) lines.push(`⚠️ <b>Not viable at $${p.equityUsed.toFixed(2)}</b>: ${esc(p.problems[0])}${p.viableAtEquity ? ` (works from about $${p.viableAtEquity})` : ''}`);
  }
  lines.push('', ...r.reasons.slice(0, 4).map((x) => `• ${esc(x)}`));
  if (r.tokenAddress) lines.push('', `Token: <code>${esc(r.tokenAddress)}</code>`);
  lines.push('', '<i>Signal only. Trade manually in Fomo if you agree. Not financial advice.</i>');
  const d = dashboardUrl();
  if (d) lines.push(`<a href="${d}">Open dashboard</a>`);
  return lines.join('\n');
}

function paperMessage(e) {
  if (e.type === 'paper-open') {
    const p = e.pos;
    return `🧪 <b>PAPER BUY ${esc(p.symbol)}</b> (simulated)\nFilled ${fp(p.entryPrice)} for $${p.costUsd.toFixed(2)} incl. $${p.feesUsd.toFixed(2)} fees\nStop ${fp(p.stop)} · Target ${fp(p.tp1)}`;
  }
  const t = e.trade;
  return `🧪 <b>PAPER SELL ${esc(t.symbol)}</b> (simulated)\n${esc(t.reason)} at ${fp(t.exitPrice)}\nP&L ${t.pnlUsd >= 0 ? '+' : ''}$${t.pnlUsd.toFixed(2)} (${t.pnlPct}%) after $${t.feesUsd.toFixed(2)} fees`;
}

async function sendAlerts(state, recs, events) {
  const A = CFG.alerts;
  const out = [];
  const watched = new Set([...CFG.majors.map((p) => `cb:${p}`)]);
  for (const r of recs) if (r.source === 'watchlist') watched.add(r.key);
  const held = new Set(state.paper.positions.map((p) => p.key));
  for (const r of recs) {
    const prev = state.lastSignals[r.key];
    const changed = !prev || prev.signal !== r.signal;
    // Cooldown stops flip-flopping signals (BUY -> HOLD -> BUY) from spamming the same alert.
    const fresh = !prev?.alertedAt || prev.alertSignal !== r.signal || now() - prev.alertedAt > A.cooldownHours * HOUR;
    let want = false;
    if (r.signal === 'BUY' && (r.plan?.viable || A.includeNotViableBuys)) want = changed && fresh;
    if (r.signal === 'SELL' && changed && (prev?.signal === 'BUY' || held.has(r.key))) want = true;
    if (r.signal === 'AVOID' && changed && prev && watched.has(r.key)) want = fresh;
    state.lastSignals[r.key] = { signal: r.signal, at: now(), alertedAt: prev?.alertedAt || null, alertSignal: prev?.alertSignal || null };
    if (want) out.push({ r, text: signalMessage(r) });
  }
  // Viable setups first, then other BUYs, then SELL/AVOID.
  const rank = (x) => (x.r.signal === 'BUY' ? (x.r.plan?.viable ? 0 : 2) : 1);
  out.sort((a, b) => rank(a) - rank(b));
  const msgs = out.slice(0, A.maxPerRun);
  if (A.paperTrades) for (const e of events) msgs.unshift({ text: paperMessage(e), paper: true });
  for (const m of msgs) {
    if (m.r) Object.assign(state.lastSignals[m.r.key], { alertedAt: now(), alertSignal: m.r.signal });
    state.alertLog.unshift({ t: now(), symbol: m.r?.symbol || 'paper', signal: m.r?.signal || 'PAPER', text: m.text.replace(/<[^>]+>/g, '').slice(0, 600) });
    if (A.enabled) { await telegram(m.text); await sleep(400); }
  }
  state.alertLog = state.alertLog.slice(0, 80);
  return msgs.length;
}

// ---------------------------------------------------------------- UNIVERSE

async function buildUniverse(state) {
  const list = [];
  const seen = new Set();
  const add = (x) => { if (!seen.has(x.key)) { seen.add(x.key); list.push(x); } };
  for (const p of CFG.majors) add({ key: `cb:${p}`, symbol: p.split('-')[0], kind: 'major', product: p, source: 'major' });

  for (const w of CFG.watchlist || []) {
    const pool = await topPoolForToken(w.network, w.token);
    if (!pool) { errors.push(`Watchlist ${w.label || w.token}: no pool found on ${w.network}`); continue; }
    add({ key: `${w.network}:${pool.poolAddress}`, symbol: w.label || pool.symbol, kind: 'meme', network: w.network, pool, source: 'watchlist' });
  }

  for (const pos of state.paper.positions) {
    if (seen.has(pos.key)) continue;
    if (pos.kind === 'major') add({ key: pos.key, symbol: pos.symbol, kind: 'major', product: pos.product, source: 'held' });
    else {
      const pool = await poolByAddress(pos.network, pos.poolAddress);
      if (pool) add({ key: pos.key, symbol: pos.symbol, kind: 'meme', network: pos.network, pool, source: 'held' });
    }
  }

  const screened = [];
  const D = CFG.discovery;
  if (D?.enabled) {
    const excl = new Set((D.excludeSymbols || []).map((s) => s.toUpperCase()));
    for (const net of D.networks || []) {
      const pools = (await trendingPools(net)).filter((p) => p.poolAddress && !excl.has(p.symbol.toUpperCase()) && !seen.has(`${net}:${p.poolAddress}`));
      let analyzed = 0, avoided = 0;
      for (const p of pools) {
        const pre = marketFlags(p, null).fatal;
        if (pre.length) { if (avoided++ < D.maxAvoidShown) screened.push(cheapAvoidRecord(p, pre)); continue; }
        if (analyzed++ < D.maxAnalyze) add({ key: `${net}:${p.poolAddress}`, symbol: p.symbol, kind: 'meme', network: net, pool: p, source: 'trending' });
      }
    }
  }
  return { list, screened };
}

// ---------------------------------------------------------------- SCAN

async function scan() {
  const started = Date.now();
  const state = await loadState();
  const { list, screened } = await buildUniverse(state);
  const equityGuess = state.paper.equity ?? state.paper.cash ?? CFG.risk.startingBalanceUsd;
  const sizingEquity = Math.max(equityGuess, 0);
  const recs = [];
  for (const a of list) {
    try {
      const r = await analyzeAsset(a, state, sizingEquity);
      if (r) recs.push(r);
    } catch (e) { errors.push(`${a.symbol}: ${e.message}`); }
  }

  // Market regime from BTC: blocks meme-coin buys when Bitcoin is in a downtrend.
  const btc = recs.find((r) => r.key === 'cb:BTC-USD');
  let regime = { state: 'unknown', text: 'Bitcoin data unavailable, so meme-coin buys are blocked this run' };
  if (btc?.indicators) {
    const x = btc.indicators;
    if (btc.price < x.ema200 && x.ema21 < x.ema40) regime = { state: 'risk-off', text: 'Bitcoin is below its 200 EMA and trending down. Meme-coin buys are blocked; majors need a stronger setup.' };
    else if (btc.price > x.ema200 && x.ema21 > x.ema40) regime = { state: 'risk-on', text: 'Bitcoin is above its 200 EMA and trending up.' };
    else regime = { state: 'neutral', text: 'Bitcoin trend is mixed.' };
  }
  for (const r of recs) {
    if (r.signal !== 'BUY') continue;
    if (r.kind === 'meme' && regime.state !== 'risk-on' && regime.state !== 'neutral') {
      r.signal = 'HOLD'; r.plan = null; r.reasons.unshift(`Market filter: ${regime.text}`);
    } else if (r.kind === 'major' && regime.state === 'risk-off' && r.score < CFG.strategy.minBuyScoreRiskOff) {
      r.signal = 'HOLD'; r.plan = null; r.reasons.unshift(`Market filter: Bitcoin is risk-off and this setup scores ${r.score} (needs ${CFG.strategy.minBuyScoreRiskOff})`);
    }
  }

  const events = [];
  managePaper(state, recs, events);
  for (const [k, v] of Object.entries(state.lastSignals)) if (now() - v.at > 7 * 24 * HOUR) delete state.lastSignals[k];
  for (const [k, v] of Object.entries(state.securityCache)) if (now() - v.checkedAt > 4 * (CFG.security.cacheHours ?? 6) * HOUR) delete state.securityCache[k];
  const alertsSent = await sendAlerts(state, recs, events);

  const order = { BUY: 0, SELL: 1, HOLD: 2, AVOID: 3 };
  const assets = [...recs.map(({ _closed, ...r }) => r), ...screened].sort((a, b) => order[a.signal] - order[b.signal] || (b.plan?.viable ? 1 : 0) - (a.plan?.viable ? 1 : 0) || a.risk.score - b.risk.score);
  const out = {
    version: VERSION, generatedAt: now(), runSeconds: Math.round((Date.now() - started) / 1000),
    dataNote: 'Prices, indicators and safety checks are LIVE public market data captured at generatedAt. Everything under "paper" is SIMULATED.',
    timeframe: '1h candles', regime, assets,
    paper: state.paper,
    settings: { fees: CFG.fees, risk: CFG.risk, filters: CFG.filters },
    alertLog: state.alertLog, alertsSentThisRun: alertsSent,
    securityCache: state.securityCache, lastSignals: state.lastSignals,
    errors: errors.slice(0, 30),
  };
  await saveJSON(STATE_FILE, out);
  console.log(`Scanned ${recs.length} assets (+${screened.length} screened out) in ${out.runSeconds}s. Alerts: ${alertsSent}. Errors: ${errors.length}`);
  for (const r of assets) console.log(`${r.signal.padEnd(5)} ${String(r.symbol).padEnd(10)} risk ${String(r.risk.score).padStart(3)} ${r.plan ? (r.plan.viable ? 'VIABLE' : 'not viable') : ''}`);
  if (errors.length) console.log('Errors:\n' + errors.join('\n'));
}

// ---------------------------------------------------------------- BACKTEST

function simulate(cs, kind, network, liquidityUsd, variant) {
  const S = CFG.strategy;
  const ind = indicators(cs);
  const start = CFG.risk.startingBalanceUsd;
  let equity = start, peak = start, maxDD = 0;
  const trades = [];
  let pos = null;
  const isMeme = kind === 'meme';
  for (let i = 201; i < cs.length - 1; i++) {
    if (pos) {
      const c = cs[i];
      let exit = null, reason = null;
      if (c.l <= pos.stop) { exit = Math.min(pos.stop, c.o); reason = 'stop'; }
      else if (c.h >= pos.tp1) { exit = Math.max(pos.tp1, c.o); reason = 'target'; }
      else {
        const ev = evaluateTech(cs, ind, i, isMeme);
        if (ev.signal === 'SELL') { exit = c.c; reason = 'sell signal'; }
        else if ((c.t - pos.t) / HOUR >= CFG.risk.maxHoldHours) { exit = c.c; reason = 'time'; }
      }
      if (exit != null) {
        const slip = slippagePct(kind, liquidityUsd, pos.size);
        const fill = exit * (1 - slip);
        let ret;
        if (variant === 'realistic') {
          const gross = pos.qty * fill;
          const proceeds = gross - feePerSide(gross) - (CFG.fees.networkFeeUsd?.[isMeme ? network : 'major'] ?? 0);
          const pnl = proceeds - pos.cost;
          equity += pnl;
          ret = pnl / pos.cost;
        } else {
          ret = fill / pos.fill - 1 - 2 * (CFG.fees.tradingFeePct / 100);
          equity *= 1 + ret;
        }
        trades.push({ entryT: pos.t, exitT: c.t, entry: sig(pos.fill), exit: sig(fill), retPct: pct(ret), reason });
        pos = null;
        peak = Math.max(peak, equity);
        maxDD = Math.max(maxDD, 1 - equity / peak);
      }
      continue;
    }
    const ev = evaluateTech(cs, ind, i, isMeme);
    if (ev.signal !== 'BUY') continue;
    const entry = cs[i + 1].o; // enter on the next candle's open: no look-ahead
    const lv = tradeLevels(cs, ind, i, entry);
    if (!lv) continue;
    if (variant === 'realistic') {
      const plan = evaluatePlan({ kind, network, liquidityUsd }, lv, equity);
      if (!plan.viable) continue;
      const size = plan.positionUsd;
      const fill = entry * (1 + slippagePct(kind, liquidityUsd, size));
      const cost = size + feePerSide(size) + (CFG.fees.networkFeeUsd?.[isMeme ? network : 'major'] ?? 0);
      pos = { t: cs[i + 1].t, fill, qty: size / fill, size, cost, stop: lv.stop, tp1: lv.tp1 };
    } else {
      const fill = entry * (1 + slippagePct(kind, liquidityUsd, 100));
      pos = { t: cs[i + 1].t, fill, size: 100, stop: lv.stop, tp1: lv.tp1 };
    }
    // The loop's next step (i + 1) is the entry candle, where exits start being checked.
  }
  const wins = trades.filter((t) => t.retPct > 0);
  const losses = trades.filter((t) => t.retPct <= 0);
  const gw = wins.reduce((s, t) => s + t.retPct, 0), gl = Math.abs(losses.reduce((s, t) => s + t.retPct, 0));
  return {
    trades: trades.length, winRatePct: trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : null,
    avgTradePct: trades.length ? Number((trades.reduce((s, t) => s + t.retPct, 0) / trades.length).toFixed(2)) : null,
    profitFactor: gl > 0 ? Number((gw / gl).toFixed(2)) : null,
    totalReturnPct: pct(equity / start - 1), endEquity: variant === 'realistic' ? usd(equity) : null, maxDrawdownPct: pct(maxDD),
    exits: trades.reduce((m, t) => ((m[t.reason] = (m[t.reason] || 0) + 1), m), {}), recentTrades: trades.slice(-15).reverse(),
  };
}

async function backtest() {
  const results = [];
  const jobs = CFG.majors.map((p) => ({ symbol: p.split('-')[0], kind: 'major', product: p }));
  for (const w of CFG.watchlist || []) jobs.push({ symbol: w.label || w.token.slice(0, 6), kind: 'meme', network: w.network, token: w.token });
  for (const j of jobs) {
    let cs = [], liq = 0, pool = null;
    if (j.kind === 'major') cs = await coinbaseCandles(j.product, 4);
    else {
      pool = await topPoolForToken(j.network, j.token);
      if (!pool) { results.push({ symbol: j.symbol, error: 'No pool found' }); continue; }
      liq = pool.liquidityUsd;
      cs = await gtCandles(j.network, pool.poolAddress, 1000);
    }
    cs = splitCandles(cs).closed;
    if (cs.length < 260) { results.push({ symbol: j.symbol, error: `Only ${cs.length} hourly candles available` }); continue; }
    const firstTradable = cs[201].c, last = cs[cs.length - 1].c;
    results.push({
      symbol: j.symbol, kind: j.kind, candles: cs.length, from: cs[0].t, to: cs[cs.length - 1].t,
      periodDays: Math.round((cs[cs.length - 1].t - cs[201].t) / 86400), buyHoldPct: pct(last / firstTradable - 1),
      realistic: simulate(cs, j.kind, j.network, liq, 'realistic'),
      signalEdge: simulate(cs, j.kind, j.network, liq, 'edge'),
    });
  }
  const out = {
    generatedAt: now(), simulated: true, startingBalance: CFG.risk.startingBalanceUsd, timeframe: '1h candles',
    notes: [
      'SIMULATED results on real historical candles. Past results do not predict future results.',
      '"Realistic" uses your balance, position sizing, Fomo-style fees with the minimum fee, slippage and the viability rules. Zero trades means the rules (correctly) refused every setup at this balance.',
      '"Signal edge" ignores the minimum fee and account size and shows the raw quality of the signals with 0.5% fees per side and slippage.',
      'Coins analysed are ones that still exist today (survivorship bias), today\'s liquidity is used for slippage, the Bitcoin market filter and contract checks are not replayed, and samples are small. Treat as a sanity check, not proof.',
    ],
    results, errors,
  };
  await saveJSON(BACKTEST_FILE, out);
  console.log(JSON.stringify(results.map((r) => ({ s: r.symbol, bh: r.buyHoldPct, real: r.realistic?.trades, realRet: r.realistic?.totalReturnPct, edgeTrades: r.signalEdge?.trades, edgeRet: r.signalEdge?.totalReturnPct, err: r.error })), null, 1));
}

// ---------------------------------------------------------------- MAIN

if (MODE === 'scan') await scan();
else if (MODE === 'backtest') await backtest();
else if (MODE === 'test-telegram') {
  const r = await telegram(`✅ <b>FOMO AI is connected.</b>\nYou'll get alerts here. ${dashboardUrl() ? `\n<a href="${dashboardUrl()}">Open dashboard</a>` : ''}`);
  console.log(r.ok ? 'Telegram test message sent.' : `Telegram failed: ${r.description || r.reason || errors.join('; ')}`);
  if (!r.ok) process.exitCode = 1;
} else if (MODE === 'reset-paper') {
  const s = await loadState();
  s.paper = freshPaper();
  await saveJSON(STATE_FILE, s);
  console.log(`Paper portfolio reset to $${CFG.risk.startingBalanceUsd}.`);
} else {
  console.error(`Unknown mode "${MODE}". Use scan, backtest, test-telegram or reset-paper.`);
  process.exitCode = 1;
}
