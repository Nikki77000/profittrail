# Profit Trail (alerts only)

Watches option spreads on AngelOne and sends a Telegram alert when the profit trail, stop loss, trailing stop loss or target is hit. **It never places orders.** Zerodha comes later.

## Run it

1. Install Node.js 20 or newer from https://nodejs.org (the LTS button).
2. Open Terminal (Mac) or Command Prompt (Windows) in this folder and run:

   ```
   node server.js
   ```

3. Open http://localhost:4600 in the browser. Keep the Terminal window open: closing it stops the alerts.
4. The first time, it asks you to **create your login** (username, and a password of at least 10 characters). After that it always asks you to sign in. Sign-in pauses for 15 minutes after 5 wrong passwords. To reset a forgotten login, delete `data/auth.json` and open the page again.

It starts in **Demo** mode with made-up prices, so you can try spreads and alerts before connecting AngelOne.

## Connect AngelOne and Telegram

Open **Settings** on the page:

- **AngelOne:** API key, Client ID, login PIN, and the **TOTP secret** (the long key shown when 2FA was set up, not the 6-digit code). The 6-digit code is made from it automatically every day.
- **Telegram:** bot token (from @BotFather) and your chat ID. Press **Start** in your bot once, then **Send test Telegram**.
- Choose **Live (AngelOne)**, press **Save settings**, then **Log in to AngelOne now**.

Details are saved only in the `data` folder on this computer and are never shown again on the page. Do not email that folder.

## Use it

1. Tick the legs of one spread in **Positions**, name it, press **Create spread**.
2. Open **Rules for this spread** and set:
   - **Profit trail:** start trailing at (e.g. 20,000) and the % fall from the peak that alerts (e.g. 20).
   - **Stop loss:** alert at a loss of (e.g. 10,000).
   - **Trailing stop loss:** activate at, lock profit at, and how the lock rises with profit.
   - **Target:** optional, off by default.
3. The peak MTM is saved and carried across days. After an exit alert the spread goes quiet until you press **Re-arm**. **Reset peak** starts fresh.

## Safety built in

- AngelOne calls are spaced under its API limits (login at most 1 per 1.5 s, positions 1 per 1.2 s, prices 1 per 0.5 s). If AngelOne says "too many requests" the tool waits 5 seconds.
- Login stops after 2 failed attempts so a wrong PIN or secret cannot lock the account. Fix the details, save, and log in again.
- In Live mode the rules run only in market hours (09:15 to 15:30 IST, Monday to Friday), so after-hours prices never move the saved peak. Exchange holidays are not included yet.
- If prices stop updating for 60 seconds during market hours, you get a Telegram warning.
- The dashboard needs your login every time (sessions last 12 hours). It opens only on this computer unless HOST is set; on a server, put it behind HTTPS and set PT_SECURE_COOKIE=1.

## Check on the first live days

- Compare the MTM shown here with the AngelOne app for the same legs, including on the day after a position is carried forward.
- Note any alert that came late or did not come.

## Tests

```
node --test test/engine.test.mjs
```
