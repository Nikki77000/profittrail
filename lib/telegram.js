// Telegram alerts. Messages are queued and sent at most one per 1.2 seconds (Telegram limits bots per chat).
let queue = Promise.resolve();

export function sendTelegram(cfg, text, log = () => {}) {
  if (!cfg?.token || !cfg?.chatId) return Promise.resolve(false);
  const job = queue.then(async () => {
    try {
      const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10000),
      });
      const j = await res.json().catch(() => ({}));
      if (!j.ok) { log(`Telegram failed: ${j.description || res.status}`); return false; }
      return true;
    } catch (e) {
      log(`Telegram failed: ${e.message}`);
      return false;
    } finally {
      await new Promise((r) => setTimeout(r, 1200));
    }
  });
  queue = job.catch(() => {});
  return job;
}
