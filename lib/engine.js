// The trailing rules. Pure functions (no network, no files) so they can be tested on their own.
//
// A spread = a group of legs the user ticks together. Its MTM = the sum of the legs' P&L.
// Rules (each optional, all in rupees except dropPct):
//   trail      : once MTM has reached `startAt`, alert when MTM falls `dropPct`% below the highest MTM seen (the peak).
//                The peak is saved and carried across days; it is never reset unless the user resets it.
//   stopLoss   : alert when MTM falls to -`amount` (a loss of that many rupees).
//   tsl        : trailing stop loss in the usual platform style. Once MTM reaches `activateAt`, profit is locked at
//                `lockAt`; for every `stepProfit` of extra peak profit the lock rises by `stepRaise`. Alert when MTM <= lock.
//   target     : alert when MTM reaches `target` (optional, off by default: the idea is to let profits run).
// After an exit alert the spread is "triggered" and stays quiet until the user re-arms it.

export const DEFAULT_SETTINGS = {
  trail: { enabled: true, startAt: 20000, dropPct: 20 },
  stopLoss: { enabled: false, amount: 10000 },
  tsl: { enabled: false, activateAt: 1000, lockAt: 100, stepProfit: 1000, stepRaise: 500 },
  target: { enabled: false, amount: 50000 },
};

export function freshState() {
  return { peak: null, peakAt: null, armedAlertSent: false, triggered: null, lastMtm: null, lastAt: null };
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
 * One tick for one spread. Returns the new state and any alerts to send.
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
      events.push({ type: hit[0], text: `EXIT ALERT. ${spread.name}: ${hit[1]}. Square off the spread now.` });
    }
  }
  return { state: st, events, levels: lv };
}

/** Spread MTM from its legs: each leg = AngelOne P&L + qty x (live price - AngelOne's price). */
export function spreadMtm(legKeys, positionsByKey, liveLtp) {
  let total = 0;
  const missing = [];
  for (const k of legKeys) {
    const p = positionsByKey.get(k);
    if (!p) { missing.push(k); continue; }
    const live = liveLtp.get(k);
    total += p.pnl + (Number.isFinite(live) && live > 0 ? p.netqty * (live - p.ltp) : 0);
  }
  return { mtm: total, missing };
}

/** Indian market hours, Monday to Friday 09:15 to 15:30 IST (exchange holidays not included). */
export function marketOpen(now = Date.now()) {
  const ist = new Date(now + 5.5 * 3600 * 1000);
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return day >= 1 && day <= 5 && mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
}
