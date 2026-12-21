// The trailing rules. Pure functions (no network, no files) so they can be tested on their own.
//
// A tracked item = one spread (legs ticked together), one single option/future leg, or one stock holding.
// Its MTM = the sum of its legs' P&L. Rules (each optional, all in rupees except the percentages):
//   trail      : once MTM has reached `startAt`, alert when MTM falls `dropPct`% below the highest MTM seen (the peak).
//                The peak is saved and carried across days; it is never reset unless the user resets it.
//   stopLoss   : alert when MTM falls to -`amount` (a loss of that many rupees).
//   tsl        : trailing stop loss in the usual platform style. Once MTM reaches `activateAt`, profit is locked at
//                `lockAt`; for every `stepProfit` of extra peak profit the lock rises by `stepRaise`. Alert when MTM <= lock.
//   target     : alert when MTM reaches `target` (optional, off by default: the idea is to let profits run).
//   peakAlert  : alert on a new peak, but only when it is at least `stepPct`% above the last peak alerted (so not on
//                every up-tick). Starts at the trail's start level when the trail is on, otherwise at the first profit.
// After an exit alert the item is "triggered" and stays quiet until the user re-arms it.

export const DEFAULT_SETTINGS = {
  trail: { enabled: true, startAt: 20000, dropPct: 20 },
  stopLoss: { enabled: false, amount: 10000 },
  tsl: { enabled: false, activateAt: 1000, lockAt: 100, stepProfit: 1000, stepRaise: 500 },
  target: { enabled: false, amount: 50000 },
  peakAlert: { enabled: true, stepPct: 5 },
};

export function freshState() {
  return { peak: null, peakAt: null, peakAlerted: null, armedAlertSent: false, triggered: null, lastMtm: null, lastAt: null };
}

const fmt = (n) => (n < 0 ? '-' : '') + '₹' + Math.abs(Math.round(n)).toLocaleString('en-IN');

/** Levels for display and for the checks. */
export function levels(settings, peak) {
  const s = settings;
  const out = { trailArmed: false, trailFloor: null, tslLock: null, stopAt: null, targetAt: null };
  if (s.trail?.enabled && peak !== null && peak >= s.trail.startAt) {
    out.trailArmed = true;
    out.trailFloor = peak * (1 - s.trail.dropPct / 100);
  }
  if (s.tsl?.enabled && peak !== null && peak >= s.tsl.activateAt) {
    const steps = s.tsl.stepProfit > 0 ? Math.floor((peak - s.tsl.activateAt) / s.tsl.stepProfit) : 0;
    out.tslLock = s.tsl.lockAt + steps * (s.tsl.stepRaise || 0);
  }
  if (s.stopLoss?.enabled) out.stopAt = -Math.abs(s.stopLoss.amount);
  if (s.target?.enabled) out.targetAt = s.target.amount;
  return out;
}

/**
 * One tick for one tracked item. Returns the new state and any alerts to send.
 * @param {object} spread  { name, settings, state }
 * @param {number} mtm     current combined MTM in rupees
 */
export function evaluate(spread, mtm, now = Date.now()) {
  const s = spread.settings;
  const st = { ...freshState(), ...spread.state };
  const events = [];
  st.lastMtm = mtm;
  st.lastAt = now;
  const before = st.peak;
  st.peak = st.peak === null ? mtm : Math.max(st.peak, mtm);
  if (st.peak !== before || !st.peakAt) st.peakAt = now; // when the peak was reached

  const lv = levels(s, st.peak);

  // New-peak alert: only for a meaningful new high (at least stepPct% above the last one alerted).
  const pa = s.peakAlert || DEFAULT_SETTINGS.peakAlert;
  if (pa.enabled && st.peak !== before && st.peak > 0) {
    const from = s.trail?.enabled ? Math.max(s.trail.startAt, 0) : 0;
    const step = 1 + Math.max(0, pa.stepPct) / 100;
    if (st.peak >= from && (st.peakAlerted === null || st.peak >= st.peakAlerted * step)) {
      const prev = st.peakAlerted;
      st.peakAlerted = st.peak;
      events.push({ type: 'NEW_PEAK', text: `${spread.name}: new peak ${fmt(st.peak)}${prev ? ` (${((st.peak / prev - 1) * 100).toFixed(1)}% above the last peak alert of ${fmt(prev)})` : ''}.` });
    }
  }

  if (lv.trailArmed && !st.armedAlertSent) {
    st.armedAlertSent = true;
    events.push({ type: 'TRAIL_ARMED', text: `${spread.name}: profit trail is now active. MTM ${fmt(mtm)} reached the start level ${fmt(s.trail.startAt)}.` });
  }

  if (!st.triggered) {
    let hit = null;
    if (lv.stopAt !== null && mtm <= lv.stopAt) hit = ['STOP_LOSS', `stop loss hit: MTM ${fmt(mtm)} (stop at ${fmt(lv.stopAt)})`];
    else if (lv.trailFloor !== null && mtm <= lv.trailFloor) hit = ['TRAIL', `profit trail hit: MTM ${fmt(mtm)} fell ${s.trail.dropPct}% from the peak ${fmt(st.peak)} (exit level ${fmt(lv.trailFloor)})`];
    else if (lv.tslLock !== null && mtm <= lv.tslLock) hit = ['TSL', `trailing stop loss hit: MTM ${fmt(mtm)} (locked profit ${fmt(lv.tslLock)}, peak ${fmt(st.peak)})`];
    else if (lv.targetAt !== null && mtm >= lv.targetAt) hit = ['TARGET', `target reached: MTM ${fmt(mtm)} (target ${fmt(lv.targetAt)})`];
    if (hit) {
      st.triggered = { type: hit[0], at: now, mtm };
      events.push({ type: hit[0], text: `EXIT ALERT. ${spread.name}: ${hit[1]}. Square off now.` });
    }
  }
  return { state: st, events, levels: lv };
}

/** MTM from the legs: each leg = broker P&L + qty x (live price - broker's price). `p.px` = price key when it differs from the leg key. */
export function spreadMtm(legKeys, positionsByKey, liveLtp) {
  let total = 0;
  const missing = [];
  for (const k of legKeys) {
    const p = positionsByKey.get(k);
    if (!p) { missing.push(k); continue; }
    const live = liveLtp.get(p.px || k);
    total += p.pnl + (Number.isFinite(live) && live > 0 ? p.netqty * (live - p.ltp) : 0);
  }
  return { mtm: total, missing };
}

// Trading sessions in IST, Monday to Friday (exchange holidays not included).
// NSE/BSE cash and F&O 09:15-15:30; MCX 09:00-23:55 (23:30 in US summer, 23:55 in US winter: the wider one is used);
// currency (CDS/BCD) 09:00-17:00; NCDEX 09:00-17:00.
const SESSIONS = {
  NSE: [555, 930], NFO: [555, 930], BSE: [555, 930], BFO: [555, 930],
  MCX: [540, 1435], CDS: [540, 1020], BCD: [540, 1020], NCDEX: [540, 1020],
};
export function sessionOpen(exchange, now = Date.now()) {
  if (process.env.PT_TEST_MARKET === 'open') return true; // tests only: behave as if markets are open
  const ist = new Date(now + 5.5 * 3600 * 1000);
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [a, b] = SESSIONS[String(exchange || 'NSE').toUpperCase()] || SESSIONS.NSE;
  return day >= 1 && day <= 5 && mins >= a && mins <= b;
}

/** NSE hours (kept for the header and older callers). */
export const marketOpen = (now = Date.now()) => sessionOpen('NSE', now);

/** Shrinks a long [time, value] series for a chart but always keeps each bucket's highest and lowest point. */
export function downsample(points, max = 240) {
  if (points.length <= max) return points;
  const size = Math.ceil(points.length / (max / 2));
  const out = [];
  for (let i = 0; i < points.length; i += size) {
    const b = points.slice(i, i + size);
    let lo = b[0], hi = b[0];
    for (const p of b) { if (p[1] < lo[1]) lo = p; if (p[1] > hi[1]) hi = p; }
    if (lo === hi) out.push(lo); else out.push(...(lo[0] <= hi[0] ? [lo, hi] : [hi, lo]));
  }
  if (out.at(-1) !== points.at(-1)) out.push(points.at(-1));
  return out;
}
