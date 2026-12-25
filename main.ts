// Solana 1H bar paper trader.
// Cross-sectional multi-horizon momentum with a trend gate, inverse-volatility
// sizing, trailing exits, and a hard drawdown brake. Deterministic, stdlib only.

type Sym = { symbol: string; priceScale: number; qtyScale: number };
type Bar = { symbol: string; o: number; h: number; l: number; c: number; v: number; depth: number };
type Pos = { symbol: string; qtyUnits: bigint; qty: number; cost: number; avg: number };

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const fin = (x: unknown, d = 0): number => {
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? n : d;
};
const big = (x: unknown): bigint => {
  try { return BigInt(String(x ?? "0").split(".")[0] || "0"); } catch { return 0n; }
};

class Trader {
  syms = new Map<string, Sym>();
  closes = new Map<string, number[]>();
  ranges = new Map<string, number[]>();
  quoteScale = 6;
  warmup = 0;
  seqSeen = -1;
  orderNo = 0;
  peakEquity = 0;
  startEquity = 0;
  entryPeak = new Map<string, number>();
  entryBar = new Map<string, number>();
  lastTradeBar = new Map<string, number>();
  fillsSeen = 0;
  haltedUntil = -1;

  hello(m: any): void {
    this.quoteScale = Math.trunc(fin(m?.capital?.quote_scale, 6));
    this.warmup = Math.max(0, Math.trunc(fin(m?.warmup_bars, 0)));
    const list = Array.isArray(m?.symbols) ? m.symbols : [];
    for (const s of list) {
      const name = String(s?.symbol ?? "");
      if (!name) continue;
      this.syms.set(name, {
        symbol: name,
        priceScale: Math.trunc(fin(s?.price_scale, 6)),
        qtyScale: Math.trunc(fin(s?.qty_scale, 6)),
      });
      if (!this.closes.has(name)) this.closes.set(name, []);
      if (!this.ranges.has(name)) this.ranges.set(name, []);
    }
    const cap = Number(big(m?.capital?.quote_units)) / 10 ** this.quoteScale;
    if (cap > 0) { this.startEquity = cap; this.peakEquity = cap; }
  }

  private price(sym: string, raw: unknown): number {
    const s = this.syms.get(sym);
    const scale = s ? s.priceScale : 6;
    return Number(big(raw)) / 10 ** scale;
  }

  private ingest(m: any): Map<string, Bar> {
    const out = new Map<string, Bar>();
    const bars = Array.isArray(m?.bars) ? m.bars : [];
    for (const b of bars) {
      const name = String(b?.symbol ?? "");
      if (!name) continue;
      if (!this.syms.has(name)) {
        this.syms.set(name, { symbol: name, priceScale: 6, qtyScale: 6 });
        this.closes.set(name, []);
        this.ranges.set(name, []);
      }
      const bar: Bar = {
        symbol: name,
        o: this.price(name, b?.o), h: this.price(name, b?.h),
        l: this.price(name, b?.l), c: this.price(name, b?.c),
        v: fin(b?.v, 0),
        depth: Number(big(b?.c_depth ?? b?.o_depth)) / 10 ** this.quoteScale,
      };
      if (!(bar.c > 0)) continue;
      out.set(name, bar);
      const hist = this.closes.get(name)!;
      hist.push(bar.c);
      if (hist.length > 400) hist.splice(0, hist.length - 400);
      const rg = this.ranges.get(name)!;
      rg.push(bar.h > 0 && bar.l > 0 ? (bar.h - bar.l) / bar.c : 0);
      if (rg.length > 400) rg.splice(0, rg.length - 400);
    }
    return out;
  }

  private ema(hist: number[], span: number): number {
    if (!hist.length) return 0;
    const k = 2 / (span + 1);
    let e = hist[Math.max(0, hist.length - span * 4)];
    for (let i = Math.max(0, hist.length - span * 4); i < hist.length; i++) e += k * (hist[i] - e);
    return e;
  }

  private ret(hist: number[], back: number): number {
    if (hist.length <= back) return 0;
    const a = hist[hist.length - 1 - back];
    return a > 0 ? hist[hist.length - 1] / a - 1 : 0;
  }

  private vol(hist: number[], n: number): number {
    const m = Math.min(n, hist.length - 1);
    if (m < 4) return 0.02;
    const rs: number[] = [];
    for (let i = hist.length - m; i < hist.length; i++) {
      if (hist[i] > 0 && hist[i - 1] > 0) rs.push(Math.log(hist[i] / hist[i - 1]));
    }
    if (rs.length < 4) return 0.02;
    const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
    const varr = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
    return clamp(Math.sqrt(varr), 0.0015, 0.12);
  }

  private rsi(hist: number[], n = 14): number {
    if (hist.length <= n) return 50;
    let gain = 0, loss = 0;
    for (let i = hist.length - n; i < hist.length; i++) {
      const d = hist[i] - hist[i - 1];
      if (d > 0) gain += d; else loss -= d;
    }
    if (loss <= 0) return 100;
    return 100 - 100 / (1 + gain / loss);
  }

  batch(m: any): any[] {
    const seq = Math.trunc(fin(m?.seq, this.seqSeen + 1));
    this.seqSeen = seq;
    const bars = this.ingest(m);
    const fills = Array.isArray(m?.fills) ? m.fills : [];
    this.fillsSeen += fills.length;

    const acct = m?.account ?? {};
    const cash = Number(big(acct.cash_quote_units)) / 10 ** this.quoteScale;
    let equity = Number(big(acct.equity_quote_units)) / 10 ** this.quoteScale;
    const positions = new Map<string, Pos>();
    const rawPos = Array.isArray(acct.positions) ? acct.positions : [];
    for (const p of rawPos) {
      const name = String(p?.symbol ?? "");
      const s = this.syms.get(name);
      if (!name || !s) continue;
      const qtyUnits = big(p?.qty);
      const qty = Number(qtyUnits) / 10 ** s.qtyScale;
      const cost = Number(big(p?.cost_quote_units)) / 10 ** this.quoteScale;
      if (qtyUnits > 0n && qty > 0) {
        positions.set(name, { symbol: name, qtyUnits, qty, cost, avg: cost > 0 ? cost / qty : 0 });
      }
    }
    if (!(equity > 0)) {
      equity = cash;
      for (const p of positions.values()) {
        const px = bars.get(p.symbol)?.c ?? this.closes.get(p.symbol)?.slice(-1)[0] ?? 0;
        equity += p.qty * px;
      }
    }
    if (!(equity > 0)) return [];
    if (!this.startEquity) this.startEquity = equity;
    this.peakEquity = Math.max(this.peakEquity, equity);

    // Warmup: learn only.
    if (seq < this.warmup) return [];
    const live = seq - this.warmup; // 0-based live bar index
    const cycle = live % 72; // final window is 72 bars; longer dev runs recycle
    const late = cycle >= 64;
    const veryLate = cycle >= 69;

    // ---- Score every symbol with enough history ----
    type Scored = { symbol: string; score: number; vol: number; px: number; trend: number; mom24: number; rsi: number; depth: number };
    const scored: Scored[] = [];
    for (const name of this.syms.keys()) {
      const hist = this.closes.get(name) ?? [];
      const bar = bars.get(name);
      if (hist.length < 10 || !bar) continue;
      const v = this.vol(hist, 24);
      const fast = this.ema(hist, 8);
      const slow = this.ema(hist, 24);
      const trend = slow > 0 ? fast / slow - 1 : 0;
      const m6 = this.ret(hist, 6);
      const m18 = this.ret(hist, Math.min(18, hist.length - 1));
      const m42 = this.ret(hist, Math.min(42, hist.length - 1));
      const r = this.rsi(hist);
      // Risk-normalised momentum; recent horizon counts most in a 72h window.
      let score =
        0.85 * (m6 / (v * Math.sqrt(6))) +
        0.75 * (m18 / (v * Math.sqrt(18))) +
        0.45 * (m42 / (v * Math.sqrt(42))) +
        6.0 * trend;
      if (r > 78) score -= (r - 78) * 0.03; // stretched: demand more proof
      if (r < 32 && m6 > 0) score += 0.25; // washed-out name turning up
      const rangeNow = (this.ranges.get(name) ?? []).slice(-6);
      const avgRange = rangeNow.length ? rangeNow.reduce((a, b) => a + b, 0) / rangeNow.length : 0;
      if (avgRange > 0.09) score -= 0.4; // wild bars: impact + gap risk
      scored.push({ symbol: name, score, vol: v, px: bar.c, trend, mom24: m18, rsi: r, depth: bar.depth });
    }
    if (!scored.length) return [];
    scored.sort((a, b) => b.score - a.score);
    const byName = new Map(scored.map((s) => [s.symbol, s]));

    // Market regime from breadth.
    const breadth = scored.filter((s) => s.trend > 0 && s.mom24 > -0.01).length / scored.length;
    const drawdown = this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;

    // ---- Target weights ----
    const targets = new Map<string, number>();
    let exposure = 0.97;
    if (drawdown > 0.14) exposure *= 0.8;
    if (drawdown > 0.19) exposure *= 0.65;
    if (late) exposure *= 0.92;
    if (veryLate) exposure *= 0.85;

    const eligible = scored.filter((s) => s.score > -0.6 && s.trend > -0.03);
    const picks = (eligible.length >= 3 ? eligible : scored).slice(0, 5);
    const medVol = [...scored].sort((a, b) => a.vol - b.vol)[Math.floor(scored.length / 2)]?.vol ?? 0.02;
    let rawSum = 0;
    const raw = new Map<string, number>();
    picks.forEach((s, i) => {
      const rankBoost = [1.2, 1.1, 1.0, 0.9, 0.8][i] ?? 0.8;
      const w = Math.max(0.35, 1 + 0.35 * s.score) * rankBoost * clamp(medVol / s.vol, 0.7, 1.35);
      raw.set(s.symbol, w);
      rawSum += w;
    });
    if (rawSum > 0) {
      for (const [name, w] of raw) targets.set(name, Math.min(0.225, (w / rawSum) * exposure));
    }

    const orders: any[] = [];
    const nextId = (): string => `o${seq}x${++this.orderNo}`;
    const valueOf = (p: Pos): number => {
      const px = byName.get(p.symbol)?.px ?? this.closes.get(p.symbol)?.slice(-1)[0] ?? 0;
      return p.qty * px;
    };

    // ---- Exits first: stops, trailing, broken trend, overweight trim ----
    let cashAfterSells = cash;
    for (const p of positions.values()) {
      if (orders.length >= 14) break;
      const s = byName.get(p.symbol);
      const px = s?.px ?? this.closes.get(p.symbol)?.slice(-1)[0] ?? 0;
      if (!(px > 0)) continue;
      const val = valueOf(p);
      const weight = val / equity;
      if (!this.entryPeak.has(p.symbol)) {
        this.entryPeak.set(p.symbol, Math.max(px, p.avg || px));
        this.entryBar.set(p.symbol, live);
      }
      this.entryPeak.set(p.symbol, Math.max(this.entryPeak.get(p.symbol)!, px));
      const peak = this.entryPeak.get(p.symbol)!;
      const gain = p.avg > 0 ? px / p.avg - 1 : 0;
      const fromPeak = peak > 0 ? px / peak - 1 : 0;
      const held = live - (this.entryBar.get(p.symbol) ?? live);
      const v = s?.vol ?? 0.02;
      const stop = -clamp(4.5 * v, 0.07, 0.13);
      const trail = gain > 0.08 ? -clamp(3.6 * v, 0.045, 0.11) : -1;

      let sellFrac = 0;
      if (gain <= stop) sellFrac = 1; // hard stop
      else if (fromPeak <= trail) sellFrac = 1; // trailing exit after a real gain
      else if (gain >= 0.35 && (s?.rsi ?? 50) > 82) sellFrac = 0.4; // take profit into stretch
      else if (s && s.score < -1.6 && s.trend < -0.015 && held >= 10) sellFrac = 1; // trend broke
      else if (!targets.has(p.symbol) && held >= 24 && (s?.score ?? 0) < -0.6 && cycle % 6 === 0) sellFrac = 1; // rotated out
      else if (weight > 0.27) sellFrac = clamp((weight - 0.24) / weight, 0, 0.6); // cap trim
      else if (veryLate && gain < -0.02) sellFrac = 0.6; // late loser cut
      else if (drawdown > 0.2 && weight > 0.12) sellFrac = 0.5; // drawdown brake

      if (sellFrac > 0) {
        let qtyUnits = sellFrac >= 0.999
          ? p.qtyUnits
          : (p.qtyUnits * BigInt(Math.floor(sellFrac * 10000))) / 10000n;
        if (qtyUnits > p.qtyUnits) qtyUnits = p.qtyUnits;
        const notional = (Number(qtyUnits) / 10 ** this.syms.get(p.symbol)!.qtyScale) * px;
        if (qtyUnits > 0n && (notional >= 1 || sellFrac >= 0.999)) {
          orders.push({ side: "sell", client_id: nextId(), symbol: p.symbol, qty: qtyUnits.toString(), max_slippage_bps: 60 });
          cashAfterSells += notional * 0.998;
          this.lastTradeBar.set(p.symbol, live);
          if (sellFrac >= 0.999) { this.entryPeak.delete(p.symbol); this.entryBar.delete(p.symbol); }
        }
      }
    }

    // ---- Entries / top-ups on a 2-bar cadence (exits run every bar) ----
    const rebalanceBar = live % 6 === 0 || positions.size === 0;
    if (!rebalanceBar || veryLate || live <= this.haltedUntil) return orders.slice(0, 16);

    let budget = Math.min(cashAfterSells, equity * 0.985);
    // Keep a small reserve unless this is the opening deployment.
    if (positions.size > 0) budget = Math.min(budget, Math.max(0, cashAfterSells - equity * 0.01));

    for (const s of picks) {
      if (orders.length >= 16 || budget < 1) break;
      const target = (targets.get(s.symbol) ?? 0) * equity;
      const held = positions.get(s.symbol);
      const heldVal = held ? valueOf(held) : 0;
      const soldAlready = orders.some((o) => o.symbol === s.symbol && o.side === "sell");
      if (soldAlready) continue;
      const gap = target - heldVal;
      const minGap = held ? Math.max(200, equity * 0.05) : Math.max(150, equity * 0.035);
      if (gap < minGap) continue;
      if (held && live - (this.lastTradeBar.get(s.symbol) ?? -99) < 10 && gap < equity * 0.08) continue;
      let notional = Math.min(gap, budget, equity * 0.23 - heldVal);
      // Respect visible pool depth when it looks like quote units.
      if (s.depth > equity * 0.5) notional = Math.min(notional, s.depth * 0.06);
      if (notional < 1) continue;
      const units = BigInt(Math.floor(notional * 10 ** this.quoteScale));
      if (units <= 0n) continue;
      orders.push({
        side: "buy", client_id: nextId(), symbol: s.symbol,
        notional_quote_units: units.toString(), max_slippage_bps: 60,
      });
      budget -= notional;
      this.lastTradeBar.set(s.symbol, live);
      if (!held) { this.entryPeak.set(s.symbol, s.px); this.entryBar.set(s.symbol, live); }
    }
    return orders.slice(0, 16);
  }
}

const trader = new Trader();
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    try {
      if (msg?.type === "hello") trader.hello(msg);
      else if (msg?.type === "batch") {
        const orders = trader.batch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg?.type === "done") {
        // Nothing to emit after done.
      }
    } catch (err) {
      if (msg?.type === "batch") {
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders: [] }) + "\n");
      }
      process.stderr.write(`error: ${String(err)}\n`);
    }
  }
});
