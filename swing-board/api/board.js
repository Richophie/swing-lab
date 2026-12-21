// 현황판 API: board.json(가상매매 장부) + 실시간 시세 → 종목별 현재가·수익률·오늘 할 일(리밸런싱 안내)
// 한국 시세: 네이버 금융, 미국 시세: Yahoo Finance. 실제 주문은 없음.
const bundled = require("../board.json");
// 장부는 배포 없이 GitHub에서 바로 읽음(매일 데이터 커밋마다 재배포하지 않도록). 실패하면 배포 때 묶인 파일 사용.
const RAW = "https://raw.githubusercontent.com/Richophie/swing-lab/main/swing-board/board.json";
let board = bundled;
let cache = { at: 0, data: null };
async function loadBoard() {
  if (cache.data && Date.now() - cache.at < 60e3) return cache.data;
  try {
    const r = await fetch(RAW + "?t=" + Math.floor(Date.now() / 60e3), { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const d = await r.json();
      if (d && d.kr && d.us && String(d.updated_at || "") >= String(bundled.updated_at || "")) { cache = { at: Date.now(), data: d }; return d; }
    }
  } catch (e) {}
  return cache.data || bundled;
}

const UA = { "User-Agent": "Mozilla/5.0 (compatible; swing-board/1.0)" };

async function getJSON(url, ms = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: UA, signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function partsIn(tz, d = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: Number(p.hour) * 60 + Number(p.minute), wd: p.weekday };
}

// ---------- 시세 ----------
async function krQuote(code, since) {
  const s = since.replace(/-/g, "");
  const [basic, bars] = await Promise.all([
    getJSON(`https://m.stock.naver.com/api/stock/${code}/basic`),
    getJSON(`https://api.stock.naver.com/chart/domestic/item/${code}/day?startDateTime=${s}0000&endDateTime=299912312359`),
  ]);
  const num = (v) => (v == null ? null : Number(String(v).replace(/,/g, "")));
  const out = { price: null, chgPct: null, bars: [] };
  if (basic) {
    out.price = num(basic.closePrice);
    out.chgPct = num(basic.fluctuationsRatio);
    if (basic.compareToPreviousPrice && basic.compareToPreviousPrice.name === "FALLING" && out.chgPct > 0) out.chgPct = -out.chgPct;
    out.status = basic.marketStatus;
  }
  if (Array.isArray(bars)) {
    out.bars = bars.map((b) => ({
      date: `${b.localDate.slice(0, 4)}-${b.localDate.slice(4, 6)}-${b.localDate.slice(6, 8)}`,
      open: b.openPrice, high: b.highPrice, low: b.lowPrice, close: b.closePrice,
    }));
  }
  if (out.price == null && out.bars.length) out.price = out.bars[out.bars.length - 1].close;
  return out;
}

async function usQuote(sym, since) {
  // 첫 매수일 이전부터 받아야 오래된 묶음의 매도일·매도가와 분할 보정이 맞음 (예전엔 range=1mo라 한 달 넘은 묶음이 엉뚱한 날 매도로 계산됨)
  const p1 = Math.floor(Date.parse((since || "2000-01-01") + "T00:00:00Z") / 1000) - 10 * 86400;
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const js = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${p1}&period2=${p2}&interval=1d&events=split`);
  const out = { price: null, chgPct: null, bars: [], splits: [] };
  const r = js && js.chart && js.chart.result && js.chart.result[0];
  if (!r) return out;
  // 주식 분할: 분할 전에 산 묶음의 매수가를 분할 기준으로 맞추기 위해 기록
  const sp = (r.events && r.events.splits) || {};
  out.splits = Object.values(sp).map((x) => ({ date: partsIn("America/New_York", new Date(x.date * 1000)).date, ratio: x.numerator / x.denominator })).filter((x) => x.ratio > 0 && x.ratio !== 1);
  const m = r.meta || {};
  out.price = m.regularMarketPrice ?? null;
  const prev = m.chartPreviousClose ?? m.previousClose;
  const q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
  (r.timestamp || []).forEach((ts, i) => {
    if (q.close[i] == null) return;
    out.bars.push({
      date: partsIn("America/New_York", new Date(ts * 1000)).date,
      open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i],
    });
  });
  // 마지막 봉의 종가가 비어 있으면(야후가 자주 그럼) 메타 정보로 채움
  if (m.regularMarketTime && out.price != null) {
    const d = partsIn("America/New_York", new Date(m.regularMarketTime * 1000)).date;
    if (!out.bars.some((b) => b.date === d)) {
      out.bars.push({ date: d, open: out.price, high: m.regularMarketDayHigh ?? out.price, low: m.regularMarketDayLow ?? out.price, close: out.price });
    }
  }
  if (out.bars.length >= 2 && out.price != null) {
    const p0 = out.bars[out.bars.length - 2].close;
    out.chgPct = ((out.price / p0) - 1) * 100;
  } else if (prev && out.price) out.chgPct = ((out.price / prev) - 1) * 100;
  return out;
}

// ---------- 판단 ----------
const BAND = 0.01; // ±1% 이내면 '보합'

function exitLabel(ret) {
  if (ret >= BAND) return { act: "익절 매도", tone: "win" };
  if (ret <= -BAND) return { act: "손절 매도", tone: "loss" };
  return { act: "보합 정리", tone: "flat" };
}

// lot: {date, entry, stop?}, q: 시세, hold: 보유 거래일 수, open: 오늘 장이 아직 안 끝났는지, today: 시장 날짜
function judge(lot, q, hold, cost, today, sessionOpen, stopPct) {
  const after = q.bars.filter((b) => b.date > lot.date);
  const price = q.price;
  const spark = [lot.entry, ...after.map((b) => b.close)];
  if (price != null && spark[spark.length - 1] !== price && !(after.length && after[after.length - 1].date === today)) spark.push(price);
  const res = { price, chgPct: q.chgPct, ret: price ? price / lot.entry - 1 - cost : null, day: after.length, hold, spark };
  const stop = lot.stop || (stopPct ? Math.round(lot.entry * (1 - stopPct)) : null);
  res.stop = stop;
  for (let k = 0; k < after.length; k++) {
    const b = after[k];
    const isToday = b.date === today;
    const live = isToday && sessionOpen;
    if (stop && b.open <= stop) {
      return { ...res, done: !live, exitDate: b.date, exitPrice: b.open, ret: b.open / lot.entry - 1 - cost, act: "손절(갭하락)", tone: "loss", day: k + 1 };
    }
    if (stop && b.low <= stop) {
      return { ...res, done: !live, exitDate: b.date, exitPrice: stop, ret: stop / lot.entry - 1 - cost, act: "손절 -" + Math.round(stopPct * 100) + "%", tone: "loss", day: k + 1 };
    }
    if (k + 1 >= hold) {
      const px = live ? price : b.close;
      const ret = px / lot.entry - 1 - cost;
      const lab = exitLabel(ret);
      return { ...res, done: !live, exitDate: b.date, exitPrice: px, ret, act: live ? "오늘 종가 " + lab.act : lab.act, tone: lab.tone, day: k + 1, sellToday: live };
    }
  }
  // 아직 보유
  const left = hold - after.length;
  let act, tone;
  if (after.length === 0) { act = "신규 편입"; tone = "new"; }
  else if (left === 1 && !sessionOpen) { act = "다음 거래일 종가 매도"; tone = "warn"; }
  else { act = `보유 (${after.length}/${hold}일)`; tone = res.ret >= BAND ? "hold-up" : res.ret <= -BAND ? "hold-down" : "hold"; }
  return { ...res, done: false, act, tone, left };
}

// 포트폴리오 흐름: 날짜별로 그날 들고 있던 종목들의 평균 수익률
function curveOf(lots, qs) {
  const dates = new Set();
  for (const l of lots) for (const b of (qs[l.code] || { bars: [] }).bars) if (b.date >= l.date) dates.add(b.date);
  return [...dates].sort().map((d) => {
    const vals = [];
    for (const l of lots) {
      const bars = (qs[l.code] || { bars: [] }).bars;
      const after = bars.filter((b) => b.date > l.date);
      const exitIdx = (l.hold || 99) - 1;
      const exitDate = after[exitIdx] ? after[exitIdx].date : "9999";
      if (d < l.date || d > exitDate) continue;
      const b = bars.find((x) => x.date === d);
      if (b) vals.push(b.close / l.entry - 1);
    }
    return vals.length ? { date: d, ret: vals.reduce((a, c) => a + c, 0) / vals.length } : null;
  }).filter(Boolean);
}

async function buildKR() {
  const kr = board.kr;
  const now = partsIn("Asia/Seoul");
  const today = now.date;
  const sessionOpen = !["Sat", "Sun"].includes(now.wd) && now.hm >= 9 * 60 && now.hm < 15 * 60 + 30;
  const codes = [...new Set(kr.lots.map((l) => l.code))];
  const since = kr.lots.reduce((m, l) => (l.date < m ? l.date : m), today);
  const qs = Object.fromEntries(await Promise.all(codes.map(async (c) => [c, await krQuote(c, since)])));
  kr.lots.forEach((l) => (l.hold = l.hold || kr.hold));
  const rows = kr.lots.map((l) => ({ ...l, ...judge(l, qs[l.code], kr.hold, kr.cost, today, sessionOpen, kr.stop_pct) }));
  return { ...kr, today, sessionOpen, rows, curve: curveOf(kr.lots, qs) };
}

async function buildUS() {
  const us = board.us;
  const now = partsIn("America/New_York");
  const today = now.date;
  const sessionOpen = !["Sat", "Sun"].includes(now.wd) && now.hm >= 9 * 60 + 30 && now.hm < 16 * 60;
  const syms = [...new Set(us.lots.map((l) => l.code))];
  const firstBuy = Object.fromEntries(syms.map((s) => [s, us.lots.filter((l) => l.code === s).reduce((m, l) => (l.date < m ? l.date : m), today)]));
  const qs = Object.fromEntries(await Promise.all(syms.map(async (s) => [s, await usQuote(s, firstBuy[s])])));
  // 분할 전에 산 묶음은 매수가를 분할 비율로 나눠서 시세(분할 반영)와 맞춤
  const lots = us.lots.map((l) => {
    // 날짜 대신 "매수가가 그날 조정 종가의 약 N배인가"로 판단 (야후 분할일 표기가 실제 조정 시작일과 다를 수 있음)
    const q = qs[l.code] || {};
    const bar = (q.bars || []).find((x) => x.date === l.date);
    const k = bar && bar.close ? l.entry / bar.close : 1;
    const f = (q.splits || []).reduce((acc, x) => (Math.abs(k / (acc * x.ratio) - 1) < 0.2 ? acc * x.ratio : acc), 1);
    return f === 1 ? l : { ...l, entry: l.entry / f, splitAdj: f };
  });
  const rows = lots.map((l) => ({ ...l, ...judge(l, qs[l.code], l.hold || us.hold, us.cost, today, sessionOpen, null) }));
  // 같은 종목 여러 묶음(매일 새로 5종목) → 종목 단위 리딩
  const latest = us.asof;
  const picksToday = new Set(us.lots.filter((l) => l.date === latest).map((l) => l.code));
  const byCode = {};
  for (const r of rows) {
    (byCode[r.code] = byCode[r.code] || { code: r.code, name: r.name, lots: [], price: r.price, chgPct: r.chgPct }).lots.push(r);
    byCode[r.code].spark = (qs[r.code] || { bars: [] }).bars.slice(-8).map((b) => b.close);
  }
  const tickers = Object.values(byCode).map((t) => {
    const open = t.lots.filter((x) => !x.done);
    const selling = open.filter((x) => x.sellToday || x.act.startsWith("다음"));
    const keep = open.filter((x) => !x.sellToday);
    const avgRet = open.length ? open.reduce((s, x) => s + (x.ret || 0), 0) / open.length : null;
    let act, tone;
    if (!open.length) { act = "정리 완료"; tone = "done"; }
    else if (picksToday.has(t.code) && open.every((x) => x.act === "신규 편입")) { act = "신규 편입"; tone = "new"; }
    else if (picksToday.has(t.code)) { act = "계속 보유 (오늘도 상위 5)"; tone = "hold"; }
    else if (keep.length === 0 || selling.length === open.length) { const lab = exitLabel(avgRet || 0); act = lab.act + " (상위 5에서 빠짐)"; tone = lab.tone; }
    else { act = "보유 후 만료분부터 매도"; tone = "warn"; }
    return { ...t, openLots: open.length, avgRet, act, tone, inToday: picksToday.has(t.code) };
  });
  return { ...us, today, sessionOpen, rows, tickers, curve: curveOf(lots, qs) };
}

module.exports = async (req, res) => {
  board = JSON.parse(JSON.stringify(await loadBoard()));
  const [kr, us] = await Promise.all([buildKR(), buildUS()]);
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=300");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ updated_at: board.updated_at, now: new Date().toISOString(), kr, us, evolve: board.evolve }));
};
