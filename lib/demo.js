// Demo broker: four made-up NIFTY option legs whose prices drift randomly. Same shapes as the AngelOne client,
// so the whole tool (spreads, trailing, Telegram) can be tried without a broker login. One per user.
const LEGS = [
  { tradingsymbol: 'NIFTY29DEC2624000CE', symboltoken: '90001', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: -150, avg: 182 },
  { tradingsymbol: 'NIFTY29DEC2624300CE', symboltoken: '90002', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: 150, avg: 96 },
  { tradingsymbol: 'NIFTY29DEC2623500PE', symboltoken: '90003', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: -150, avg: 141 },
  { tradingsymbol: 'NIFTY29DEC2623200PE', symboltoken: '90004', exchange: 'NFO', producttype: 'CARRYFORWARD', netqty: 150, avg: 70 },
];

export class DemoBroker {
  constructor() {
    this.session = { at: Date.now() };
    this.price = new Map(LEGS.map((l) => [l.symboltoken, l.avg]));
    this.trend = 1; // +1: premiums decay (the short spread makes money); -1: premiums rise (it loses)
    this.spot = 23750; // NIFTY spot for the demo
  }
  async holdings() {
    return [
      { tradingsymbol: 'RELIANCE-EQ', symboltoken: '2885', exchange: 'NSE', quantity: '50', averageprice: '1240.5', ltp: (1240.5 + (this.spot - 23700) * 0.4).toFixed(2) },
      { tradingsymbol: 'HDFCBANK-EQ', symboltoken: '1333', exchange: 'NSE', quantity: '40', averageprice: '1650', ltp: (1650 - (this.spot - 23700) * 0.3).toFixed(2) },
    ];
  }
  async equityToken() { return null; }
  async futureToken() { return null; }
  async quoteOhlc(refs) {
    return new Map(refs.filter((r) => String(r.token) === '99926000').map((r) => [`${r.exchange}:${r.token}`, { ltp: this.spot, close: 23680 }]));
  }
  ready() { return true; }
  resetLoginGuard() {}
  async login() { this.session = { at: Date.now() }; return this.session; }

  tick() {
    if (Math.random() < 0.03) this.trend = -this.trend; // the trend flips now and then, so the trail gets tested
    for (const l of LEGS) {
      const p = this.price.get(l.symboltoken);
      const move = (Math.random() - 0.5) * 2 - this.trend * (l.netqty < 0 ? 0.6 : 0.25);
      this.price.set(l.symboltoken, Math.max(1, p + move));
    }
    this.spot += (Math.random() - 0.5) * 12;
  }

  async positions() {
    return LEGS.map((l) => {
      const ltp = this.price.get(l.symboltoken);
      return { ...l, symbolname: 'NIFTY', ltp: ltp.toFixed(2), pnl: ((ltp - l.avg) * l.netqty).toFixed(2), buyavgprice: l.avg, sellavgprice: l.avg, netqty: String(l.netqty) };
    });
  }

  async ltp(req) {
    this.tick();
    const hold = { 2885: 1240.5 + (this.spot - 23700) * 0.4, 1333: 1650 - (this.spot - 23700) * 0.3 };
    return new Map(req.map((r) => [`${r.exchange}:${r.token}`, String(r.token) === '99926000' ? this.spot : hold[r.token] ?? this.price.get(String(r.token))]));
  }
}
