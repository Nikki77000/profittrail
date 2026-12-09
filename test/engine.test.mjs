import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, freshState, DEFAULT_SETTINGS, spreadMtm, marketOpen, levels } from '../lib/engine.js';
import { totp } from '../lib/totp.js';
import { Lane, RateLimited } from '../lib/limiter.js';

const spread = (over = {}) => ({ name: 'Test', settings: structuredClone({ ...DEFAULT_SETTINGS, ...over }), state: freshState() });
const run = (sp, values) => {
  const events = [];
  for (const v of values) { const r = evaluate(sp, v); sp.state = r.state; events.push(...r.events); }
  return events;
};

test("kaka's example: start at 20k, peak 30k, 20% drop alerts at 24k", () => {
  const sp = spread();
  const ev = run(sp, [5000, 15000, 21000, 30000, 27000, 24500]);
  assert.deepEqual(ev.map((e) => e.type), ['TRAIL_ARMED']);
  const ev2 = run(sp, [24000]);
  assert.equal(ev2[0].type, 'TRAIL');
  assert.equal(sp.state.peak, 30000);
});

test('no trail alert before the start level is reached', () => {
  const sp = spread();
  assert.deepEqual(run(sp, [19000, 5000, -3000]), []);
});

test('only one exit alert until re-armed; the peak is kept', () => {
  const sp = spread();
  run(sp, [30000, 20000]);
  assert.deepEqual(run(sp, [19000, 18000]), []);
  sp.state.triggered = null; // re-arm
  assert.equal(run(sp, [23000])[0].type, 'TRAIL');
});

test('peak carries over: a new day starts from the saved state', () => {
  const sp = spread();
  run(sp, [30000, 28000]);
  const saved = JSON.parse(JSON.stringify(sp.state)); // as written to disk overnight
  const next = { ...spread(), state: saved };
  assert.equal(run(next, [26000]).length, 0);
  assert.equal(run(next, [23900])[0].type, 'TRAIL');
});

test('stop loss alerts at the loss amount', () => {
  const sp = spread({ stopLoss: { enabled: true, amount: 10000 } });
  assert.deepEqual(run(sp, [-5000, -9999]), []);
  assert.equal(run(sp, [-10000])[0].type, 'STOP_LOSS');
});

test('trailing stop loss: activate 1000, lock 100, +500 lock per +1000 profit', () => {
  const s = { ...DEFAULT_SETTINGS, trail: { enabled: false, startAt: 0, dropPct: 20 }, tsl: { enabled: true, activateAt: 1000, lockAt: 100, stepProfit: 1000, stepRaise: 500 } };
  assert.equal(levels(s, 500).tslLock, null);
  assert.equal(levels(s, 1000).tslLock, 100);
  assert.equal(levels(s, 3500).tslLock, 1100);
  const sp = spread(s);
  assert.deepEqual(run(sp, [1000, 3500, 1200]), []);
  assert.equal(run(sp, [1100])[0].type, 'TSL');
});

test('target is off by default and alerts when on', () => {
  assert.deepEqual(run(spread({ trail: { enabled: false, startAt: 0, dropPct: 20 } }), [999999]), []);
  const sp = spread({ target: { enabled: true, amount: 40000 } });
  assert.equal(run(sp, [40000]).at(-1).type, 'TARGET');
});

test('spread MTM: broker P&L moved by the live price; missing legs reported', () => {
  const pos = new Map([
    ['NFO:1', { pnl: 1000, netqty: -50, ltp: 100 }],
    ['NFO:2', { pnl: -200, netqty: 50, ltp: 40 }],
  ]);
  const live = new Map([['NFO:1', 90], ['NFO:2', 38]]);
  const r = spreadMtm(['NFO:1', 'NFO:2', 'NFO:3'], pos, live);
  assert.equal(r.mtm, 1000 + 500 + -200 - 100);
  assert.deepEqual(r.missing, ['NFO:3']);
});

test('market hours in IST', () => {
  assert.equal(marketOpen(Date.parse('2026-12-08T04:00:00Z')), true);  // Tue 09:30 IST
  assert.equal(marketOpen(Date.parse('2026-12-08T03:30:00Z')), false); // Tue 09:00 IST
  assert.equal(marketOpen(Date.parse('2026-12-12T05:00:00Z')), false); // Saturday
});

test('TOTP matches the RFC 6238 test vector', () => {
  // RFC 6238 SHA-1 secret "12345678901234567890" in base32; at T=59s the 8-digit code is 94287082.
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59 * 1000, 30, 8), '94287082');
});

test('rate-limit lane spaces calls and backs off after a 429', async () => {
  const lane = new Lane('t', 100);
  const times = [];
  await Promise.all([1, 2, 3].map(() => lane.run(async () => times.push(Date.now()))));
  assert.ok(times[1] - times[0] >= 95 && times[2] - times[1] >= 95);
  await lane.run(async () => { throw new RateLimited('x'); }).catch(() => {});
  assert.ok(lane.pausedUntil - Date.now() > 4000);
});

test('login: scrypt hash verifies only the right password', async () => {
  const { hashPassword, verifyPassword } = await import('../lib/auth.js');
  const rec = hashPassword('correct horse battery');
  assert.equal(verifyPassword('correct horse battery', rec), true);
  assert.equal(verifyPassword('wrong password!', rec), false);
  assert.notEqual(rec.hash, hashPassword('correct horse battery').hash); // different salt each time
});

test('peak time is recorded when the peak rises, and kept when MTM falls', () => {
  const sp = spread();
  sp.state = evaluate(sp, 1000, 1000).state;
  sp.state = evaluate(sp, 5000, 2000).state;
  assert.equal(sp.state.peakAt, 2000);
  sp.state = evaluate(sp, 3000, 3000).state;
  assert.equal(sp.state.peakAt, 2000);
});

test('entry price and underlying from an AngelOne position row', async () => {
  const { normalisePosition } = await import('../lib/angel.js');
  const short = normalisePosition({ exchange: 'NFO', symboltoken: '1', tradingsymbol: 'RELIANCE29DEC261300CE', netqty: '-500', buyavgprice: '0', sellavgprice: '21.5', pnl: '0', ltp: '20' });
  assert.equal(short.entry, 21.5); assert.equal(short.underlying, 'RELIANCE');
  const long = normalisePosition({ exchange: 'NFO', symboltoken: '2', tradingsymbol: 'NIFTY29DEC2624000CE', symbolname: 'NIFTY', netqty: '75', buyavgprice: '182', sellavgprice: '0', pnl: '0', ltp: '190' });
  assert.equal(long.entry, 182); assert.equal(long.underlying, 'NIFTY');
});

test('underlying: index, stock, and commodity option -> same-month future', async () => {
  const { underlyingName } = await import('../lib/angel.js');
  assert.equal(underlyingName({ exchange: 'NFO', tradingsymbol: 'NIFTY29DEC2624000CE', symbolname: 'NIFTY' }), 'NIFTY');
  assert.equal(underlyingName({ exchange: 'NFO', tradingsymbol: 'RELIANCE29DEC261300PE' }), 'RELIANCE');
  assert.equal(underlyingName({ exchange: 'MCX', tradingsymbol: 'CRUDEOIL16DEC265500CE', symbolname: 'CRUDEOIL', expirydate: '16DEC2026' }), 'CRUDEOIL DEC26 FUT');
  assert.equal(underlyingName({ exchange: 'MCX', tradingsymbol: 'GOLDM05JAN27FUT', symbolname: 'GOLDM' }), 'GOLDM');
});
