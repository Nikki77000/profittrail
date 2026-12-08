// One "lane" per broker endpoint: calls in a lane run one at a time, at least `minGapMs` apart.
// This keeps every endpoint under the broker's per-second limit no matter how often the engine asks.
export class RateLimited extends Error {}

export class Lane {
  constructor(name, minGapMs) {
    this.name = name;
    this.minGapMs = minGapMs;
    this.last = 0;
    this.chain = Promise.resolve();
    this.pausedUntil = 0;
  }

  run(fn) {
    const job = this.chain.then(async () => {
      const wait = Math.max(this.last + this.minGapMs, this.pausedUntil) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.last = Date.now();
      try {
        return await fn();
      } catch (e) {
        // Broker said "too many requests": back off this lane for 5 seconds before anything else is sent.
        if (e instanceof RateLimited) this.pausedUntil = Date.now() + 5000;
        throw e;
      }
    });
    this.chain = job.catch(() => {});
    return job;
  }
}
