// Demo broker: four made-up NIFTY option legs whose prices drift randomly. Same shapes as the AngelOne client,
// so the whole tool (spreads, trailing, Telegram) can be tried without a broker login.
const legs = [
  { tradingsymbol: 'NIFTY29DEC2624000CE', symboltoken: '90001', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: -150, avg: 182 },
  { tradingsymbol: 'NIFTY29DEC2624300CE', symboltoken: '90002', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: 150, avg: 96 },
  { tradingsymbol: 'NIFTY29DEC2623500PE', symboltoken: '90003', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: -150, avg: 141 },
  { tradingsymbol: 'NIFTY29DEC2623200PE', symboltoken: '90004', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: 150, avg: 70 },
];
const price = new Map(legs.map((l) => [l.symboltoken, l.avg]));
let trend = 1; // +1: premiums decay (the short spread makes money); -1: premiums rise (it loses)

export class DemoBroker {
  constructor() { this.session = { at: Date.now() }; }
  ready() { return true; }
  resetLoginGuard() {}
  async login() { this.session = { at: Date.now() }; return this.session; }

  tick() {
    if (Math.random() < 0.03) trend = -trend; // the trend flips now and then, so the trail gets tested
    for (const l of legs) {
      const p = price.get(l.symboltoken);
      const move = (Math.random() - 0.5) * 2 - trend * (l.netqty < 0 ? 0.6 : 0.25);
      price.set(l.symboltoken, Math.max(1, p + move));
    }
  }

  async positions() {
    return legs.map((l) => {
      const ltp = price.get(l.symboltoken);
      return { ...l, ltp: ltp.toFixed(2), pnl: ((ltp - l.avg) * l.netqty).toFixed(2), buyavgprice: l.avg, sellavgprice: l.avg, netqty: String(l.netqty) };
    });
  }

  async ltp(req) {
    this.tick();
    return new Map(req.map((r) => [`${r.exchange}:${r.token}`, price.get(String(r.token))]));
  }
}
