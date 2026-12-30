import { pool } from './index.js';

export async function syncSchema() {
  const client = await pool.connect();
  try {
    // 1. Execute Consolidated Table Creation, Column Alterations, and Index Creations in 1 roundtrip
    const consolidatedSchemaQuery = `
      BEGIN;

      -- Users table
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        email_verified BOOLEAN DEFAULT false,
        phone TEXT,
        photo TEXT,
        subscription_tier TEXT DEFAULT 'Free',
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS photo TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_tier TEXT DEFAULT 'Free';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_drive_refresh_token TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_expires_at TIMESTAMP;

      -- Accounts table
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        balance NUMERIC DEFAULT 0,
        icon TEXT,
        color TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES accounts(id) ON DELETE CASCADE;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS bank_name TEXT;
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS payment_modes TEXT[];
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS loan_details JSONB;

      -- Categories table
      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        icon TEXT,
        color TEXT,
        parent_id TEXT REFERENCES categories(id) ON DELETE CASCADE
      );

      -- Transactions table
      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        amount NUMERIC NOT NULL,
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
        to_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        date TEXT NOT NULL,
        note TEXT,
        photo TEXT,
        repeat_group_id TEXT,
        repeat_end_date TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'expense';
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_method TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS note TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS to_account_id TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS photo TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_group_id TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_end_date TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS is_recurring BOOLEAN DEFAULT false;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_frequency TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS subcategory_id TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS title TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_interval INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_day_of_month INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS next_due_date TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_end_type TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_occurrences_total INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS repeat_occurrences_current INTEGER DEFAULT 0;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS auto_create BOOLEAN DEFAULT true;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reminder_days_before INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS loan_account_id TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS loan_event TEXT;
      CREATE INDEX IF NOT EXISTS idx_transactions_loan ON transactions(user_id,loan_account_id);

      -- Legacy bookmarks retained for SQL migration compatibility.
      CREATE TABLE IF NOT EXISTS bookmarks (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, transaction_id)
      );

      -- AI Chat Messages table
      CREATE TABLE IF NOT EXISTS ai_chat_messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Budgets table
      CREATE TABLE IF NOT EXISTS budgets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category_id TEXT REFERENCES categories(id) ON DELETE CASCADE,
        amount NUMERIC NOT NULL DEFAULT 0,
        period TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Savings Goals table
      CREATE TABLE IF NOT EXISTS savings_goals (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        target_amount NUMERIC NOT NULL,
        current_amount NUMERIC DEFAULT 0,
        month TEXT,
        category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
        account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS month TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS target_date TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS emoji TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS color TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS start_date TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS tracking_mode TEXT DEFAULT 'Manual';
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'one-time';
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS linked_account TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS carry_forward BOOLEAN DEFAULT false;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS notes TEXT;
      ALTER TABLE savings_goals ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';

      CREATE TABLE IF NOT EXISTS goal_contributions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        goal_id TEXT NOT NULL REFERENCES savings_goals(id) ON DELETE CASCADE,
        amount NUMERIC NOT NULL CHECK(amount > 0),
        note TEXT, account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        account_name TEXT, date TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_goal_contributions_user_goal ON goal_contributions(user_id, goal_id);

      CREATE TABLE IF NOT EXISTS passkey_credentials (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        public_key TEXT NOT NULL, counter BIGINT NOT NULL DEFAULT 0, transports TEXT[] NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_used_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_passkey_credentials_user ON passkey_credentials(user_id);
      CREATE TABLE IF NOT EXISTS passkey_challenges (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL, challenge TEXT NOT NULL, origin TEXT NOT NULL, credential_id TEXT,
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expiry ON passkey_challenges(expires_at);

      CREATE TABLE IF NOT EXISTS drive_oauth_states (
        state TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        verifier TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drive_oauth_expiry ON drive_oauth_states(expires_at);

      -- Settings table
      CREATE TABLE IF NOT EXISTS settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT,
        PRIMARY KEY (user_id, key)
      );

      -- OTP Codes table
      CREATE TABLE IF NOT EXISTS otp_codes (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        code TEXT NOT NULL,
        type TEXT NOT NULL,
        name TEXT,
        password TEXT,
        phone TEXT,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS phone TEXT;

      -- Login Devices table
      CREATE TABLE IF NOT EXISTS login_devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_hash TEXT NOT NULL,
        device_info TEXT NOT NULL,
        ip_address TEXT,
        first_seen TIMESTAMP DEFAULT NOW(),
        last_seen TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, device_hash)
      );

      -- Coupon Redemptions table (tracks which promo codes each user has used)
      CREATE TABLE IF NOT EXISTS coupon_redemptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code TEXT NOT NULL,
        redeemed_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, code)
      );

      -- Page Analytics table (tracks which screens users visit)
      CREATE TABLE IF NOT EXISTS page_analytics (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        page TEXT NOT NULL,
        visited_at TIMESTAMP DEFAULT NOW()
      );

      -- Payments table (Razorpay checkout + QR flows; one row per order or QR code)
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        order_id TEXT UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        plan TEXT NOT NULL,
        billing_cycle TEXT NOT NULL DEFAULT 'monthly',
        amount INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'created',
        method TEXT NOT NULL DEFAULT 'checkout',
        razorpay_payment_id TEXT,
        qr_code_id TEXT UNIQUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

-- Subscription and support metadata, authentication audit, recoverable deletion.
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_source TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_method TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS login_events (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 method TEXT NOT NULL, occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_login_events_user_at ON login_events(user_id,occurred_at DESC);
CREATE TABLE IF NOT EXISTS support_tickets (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 category TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
 reply TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_support_user_at ON support_tickets(user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS admin_audit_log (
 id TEXT PRIMARY KEY, admin_id TEXT REFERENCES users(id) ON DELETE SET NULL,
 target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, action TEXT NOT NULL,
 details TEXT, occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit_log(target_user_id,occurred_at DESC);
CREATE TABLE IF NOT EXISTS deleted_transactions (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 record JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deleted_transactions_expiry ON deleted_transactions(expires_at);

      -- Performance Indexes
      CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
      CREATE INDEX IF NOT EXISTS idx_transactions_category_id ON transactions(category_id);
      CREATE INDEX IF NOT EXISTS idx_categories_user_id ON categories(user_id);
      CREATE INDEX IF NOT EXISTS idx_accounts_user_id ON accounts(user_id);
      CREATE INDEX IF NOT EXISTS idx_budgets_user_id ON budgets(user_id);
      CREATE INDEX IF NOT EXISTS idx_savings_goals_user_id ON savings_goals(user_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_is_recurring ON transactions(is_recurring);
      CREATE INDEX IF NOT EXISTS idx_transactions_recurring_due ON transactions(next_due_date) WHERE is_recurring = true AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_transactions_occurrence ON transactions(user_id, repeat_group_id, date) WHERE repeat_group_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_page_analytics_page ON page_analytics(page);
      CREATE INDEX IF NOT EXISTS idx_page_analytics_user_id ON page_analytics(user_id);
      CREATE INDEX IF NOT EXISTS idx_page_analytics_visited_at ON page_analytics(visited_at);
      CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);
      CREATE INDEX IF NOT EXISTS idx_payments_qr_code_id ON payments(qr_code_id);

      -- Composite indexes for common filter/aggregate query shapes (user_id + date range, user_id + category, account lookups)
      CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date DESC);
      CREATE INDEX IF NOT EXISTS idx_transactions_user_category ON transactions(user_id, category_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_user_type_date ON transactions(user_id, type, date);
      CREATE INDEX IF NOT EXISTS idx_transactions_account_id ON transactions(account_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_to_account_id ON transactions(to_account_id);

      COMMIT;
    `;

    await client.query(consolidatedSchemaQuery);

    // 2. Conditional Schema Migrations (Run separately to handle errors gracefully)
    
    // Rename password_hash to password for legacy users
    try {
      const { rows: cols } = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'password_hash'
      `);
      if (cols.length > 0) {
        await client.query(`ALTER TABLE users RENAME COLUMN password_hash TO password`);
      }
    } catch(e) { /* ignore */ }

    // Allow NULL password for Google OAuth-only accounts
    try {
      await client.query(`ALTER TABLE users ALTER COLUMN password DROP NOT NULL`);
    } catch(e) { /* ignore */ }

    // Make account_id nullable on transactions
    try { 
      await client.query(`ALTER TABLE transactions ALTER COLUMN account_id DROP NOT NULL`); 
    } catch(e) { /* ignore */ }

    // Drop FK constraints on transactions so frontend local IDs don't cause errors
    try {
      const { rows: fks } = await client.query(`
        SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_name = 'transactions' AND constraint_type = 'FOREIGN KEY'
        AND (constraint_name LIKE '%account_id%' OR constraint_name LIKE '%category_id%' OR constraint_name LIKE '%to_account_id%')
      `);
      for (const fk of fks) {
        await client.query(`ALTER TABLE transactions DROP CONSTRAINT IF EXISTS "${fk.constraint_name}"`);
      }
    } catch(e) { /* ignore */ }

    // Rename budgets.month to budgets.period if legacy column exists
    try {
      const { rows: budgetCols } = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'budgets' AND column_name = 'month'
      `);
      if (budgetCols.length > 0) {
        const { rows: periodCols } = await client.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'budgets' AND column_name = 'period'
        `);
        if (periodCols.length === 0) {
          await client.query(`ALTER TABLE budgets RENAME COLUMN month TO period`);
        }
      }
    } catch(e) { /* ignore */ }

    // Drop old budget constraints
    try {
      await client.query(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_user_id_category_id_month_key`);
    } catch(e) { /* ignore */ }

    // Drop FK constraints on budgets so frontend local category IDs don't cause insert errors
    // (mirrors the same workaround already applied to transactions above)
    try {
      const { rows: budgetFks } = await client.query(`
        SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_name = 'budgets' AND constraint_type = 'FOREIGN KEY'
        AND constraint_name LIKE '%category_id%'
      `);
      for (const fk of budgetFks) {
        await client.query(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS "${fk.constraint_name}"`);
      }
    } catch(e) { /* ignore */ }

    // Add created_at column if missing (old tables predate this column)
    try {
      await client.query(`ALTER TABLE budgets ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
    } catch(e) { /* ignore */ }

    console.log("✅ Database schema synchronized successfully.");
  } catch (error) {
    console.error("❌ Error syncing database schema:", error);
    throw error;
  } finally {
    client.release();
  }
}
