// PostgreSQL: users, sessions, per-user settings (broker secrets encrypted), spreads and alerts.
// DATABASE_URL is required. Tables are created on start (safe to run every time).
import pg from 'pg';

let pool = null;
function getPool() {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set. ProfitTrail needs a PostgreSQL database (see README).');
  // Render's internal address needs no SSL; its external address (and most hosted databases) do.
  const ssl = process.env.PGSSLMODE === 'require' || /\.render\.com|sslmode=require/.test(url) ? { rejectUnauthorized: false } : false;
  pool = new pg.Pool({ connectionString: url, ssl, max: 10 });
  pool.on('error', (e) => console.error('[db] idle client error', e.message));
  return pool;
}

export const q = (text, params) => getPool().query(text, params);
export const close = () => pool?.end();

export async function migrate() {
  await q(`
    CREATE TABLE IF NOT EXISTS pt_users (
      id serial PRIMARY KEY,
      username text NOT NULL,
      username_lc text NOT NULL UNIQUE,
      salt text NOT NULL,
      hash text NOT NULL,
      role text NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
      active boolean NOT NULL DEFAULT true,
      must_change_password boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_login_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS pt_sessions (
      token_hash text PRIMARY KEY,
      user_id int NOT NULL REFERENCES pt_users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS pt_settings (
      user_id int PRIMARY KEY REFERENCES pt_users(id) ON DELETE CASCADE,
      mode text NOT NULL DEFAULT 'demo' CHECK (mode IN ('demo', 'live')),
      secrets text,
      positions_every int NOT NULL DEFAULT 15,
      prices_every int NOT NULL DEFAULT 2,
      alert_outside_market boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS pt_spreads (
      id uuid PRIMARY KEY,
      user_id int NOT NULL REFERENCES pt_users(id) ON DELETE CASCADE,
      name text NOT NULL,
      legs jsonb NOT NULL,
      settings jsonb NOT NULL,
      state jsonb NOT NULL,
      enabled boolean NOT NULL DEFAULT true,
      mode text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS pt_spreads_user ON pt_spreads(user_id);
    CREATE TABLE IF NOT EXISTS pt_alerts (
      id bigserial PRIMARY KEY,
      user_id int NOT NULL REFERENCES pt_users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      type text NOT NULL,
      spread text,
      text text NOT NULL,
      sent boolean
    );
    CREATE INDEX IF NOT EXISTS pt_alerts_user ON pt_alerts(user_id, created_at DESC);
    -- v0.3: kinds (spread / single / holding), History (closed trades are kept, never deleted), journal, card order
    ALTER TABLE pt_settings ADD COLUMN IF NOT EXISTS broker text NOT NULL DEFAULT 'angel';
    ALTER TABLE pt_spreads ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'spread';
    ALTER TABLE pt_spreads ADD COLUMN IF NOT EXISTS closed_at timestamptz;
    ALTER TABLE pt_spreads ADD COLUMN IF NOT EXISTS exit_mtm numeric;
    ALTER TABLE pt_spreads ADD COLUMN IF NOT EXISTS journal jsonb NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE pt_spreads ADD COLUMN IF NOT EXISTS sort_order int NOT NULL DEFAULT 0;
    -- v0.4: Google Authenticator (TOTP) sign-in. Secrets are encrypted with PT_SECRET_KEY; backup codes stored as hashes.
    ALTER TABLE pt_users ADD COLUMN IF NOT EXISTS totp_enabled boolean NOT NULL DEFAULT false;
    ALTER TABLE pt_users ADD COLUMN IF NOT EXISTS totp_secret text;
    ALTER TABLE pt_users ADD COLUMN IF NOT EXISTS totp_pending text;
    ALTER TABLE pt_users ADD COLUMN IF NOT EXISTS totp_last_step bigint;
    ALTER TABLE pt_users ADD COLUMN IF NOT EXISTS totp_backup jsonb NOT NULL DEFAULT '[]'::jsonb;
  `);
}
