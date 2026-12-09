# ProfitTrail (alerts only, multi-user)

Watches option spreads (index and stock F&O, options and futures legs) on AngelOne and sends a Telegram alert when the profit trail, stop loss, trailing stop loss or target is hit. **It never places orders.** Zerodha comes later.

Every user has their own login, broker connection, Telegram, spreads, peaks and alerts. One user never sees another's data.

## What it needs

- Node.js 20 or newer
- PostgreSQL (tables are created automatically on start)
- Environment variables:

| Variable | What it is |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `PT_SECRET_KEY` | Long random string. Encrypts each user's broker and Telegram details. **Never change it** once users have saved details, or those details can no longer be read |
| `PT_SETUP_CODE` | Secret phrase needed once, to create the first (admin) account |
| `HOST` | `0.0.0.0` on a server (default `127.0.0.1`, this computer only) |
| `PT_SECURE_COOKIE` | `1` behind HTTPS |
| `PT_TRUST_PROXY` | `1` behind Render or Nginx, so sign-in limits use the visitor's real IP |

## Deploy on Render

`render.yaml` creates the web service (Starter, always on) and its own PostgreSQL database, generates `PT_SECRET_KEY`, and asks for `PT_SETUP_CODE`. In Render: **New → Blueprint → this repo/branch → Apply**.

## Accounts

- **First visit:** create the admin account with the setup code.
- **Admin → Users:** add users with a temporary password, reset passwords, switch accounts off or delete them (deleting removes their spreads, alerts and settings). There is always at least one active admin.
- **New users** must choose their own password at their first sign-in.
- **Everyone:** Settings → Your account → change password (other devices are signed out).
- Passwords are stored as salted scrypt hashes; sessions are stored as hashes and last 12 hours; 5 wrong passwords from one address pause sign-in for 15 minutes.

## Connect AngelOne and Telegram (each user)

Settings:
- **AngelOne:** API key, Client ID, login PIN, and the **TOTP secret** (the long key from 2FA setup, not the 6-digit code). The daily code is generated automatically.
- **Telegram:** bot token (from @BotFather) and your chat ID (from @userinfobot). Press Start in your bot once, then **Send test Telegram**.
- Choose **Live (AngelOne)**, **Save settings**, then **Log in to AngelOne now**.

## Use it

1. Tick the legs of one spread in **Positions**, name it, **Create spread**.
2. Set its rules: profit trail (start level, % fall from peak), stop loss, trailing stop loss, optional target.
3. The peak MTM is saved in the database and carried across days. After an exit alert the spread goes quiet until **Re-arm**. **Reset peak** starts fresh.

## Safety built in

- AngelOne calls are spaced under its API limits, per user; a "too many requests" reply pauses that queue for 5 seconds.
- Broker login stops after 2 failed attempts so a wrong PIN or secret cannot lock the account.
- Rules run only in market hours (09:15 to 15:30 IST, Monday to Friday) in Live mode. Exchange holidays are not included yet.
- No fresh prices for 60 seconds during market hours sends a Telegram warning.

## Tests

```
npm test                                                                                   # trailing rules, TOTP, rate limits, passwords
TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/profittrail_test npm run test:e2e   # full server against a throwaway local PostgreSQL
```
