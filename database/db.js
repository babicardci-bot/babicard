const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

// Sur Railway, utiliser /data (volume persistant) si disponible
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'giftcard.db');

// Créer le dossier si nécessaire
const DB_DIR = path.dirname(DB_PATH);
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

let dbInstance = null;

function getDb() {
  if (!dbInstance) {
    dbInstance = new Database(DB_PATH);
    dbInstance.pragma('journal_mode = WAL');
    dbInstance.pragma('foreign_keys = ON');
  }
  return dbInstance;
}

function initializeDatabase() {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      phone TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'client' CHECK(role IN ('client', 'admin', 'seller')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS seller_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      shop_name TEXT NOT NULL,
      description TEXT,
      logo_url TEXT DEFAULT '',
      wave_number TEXT,
      orange_number TEXT,
      commission_rate REAL NOT NULL DEFAULT 10,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','suspended')),
      admin_note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      approved_at DATETIME,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL,
      image_url TEXT,
      price INTEGER NOT NULL,
      denomination TEXT NOT NULL,
      platform TEXT NOT NULL,
      stock_count INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      seller_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (seller_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      pin TEXT,
      serial TEXT,
      status TEXT NOT NULL DEFAULT 'available',
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      sold_at DATETIME,
      order_id INTEGER,
      FOREIGN KEY (product_id) REFERENCES products(id),
      FOREIGN KEY (order_id) REFERENCES orders(id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      total_amount INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'pending',
      payment_ref TEXT,
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      paid_at DATETIME,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      card_id INTEGER,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price INTEGER NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id),
      FOREIGN KEY (product_id) REFERENCES products(id),
      FOREIGN KEY (card_id) REFERENCES cards(id)
    );

    CREATE TABLE IF NOT EXISTS seller_earnings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seller_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL,
      order_item_id INTEGER NOT NULL,
      sale_amount INTEGER NOT NULL,
      commission_amount INTEGER NOT NULL,
      net_amount INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','available','withdrawn','reversed')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (seller_id) REFERENCES users(id),
      FOREIGN KEY (order_id) REFERENCES orders(id)
    );

    CREATE TABLE IF NOT EXISTS withdrawal_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seller_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      payment_method TEXT NOT NULL CHECK(payment_method IN ('wave','orange_money')),
      payment_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','paid','rejected')),
      admin_note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      processed_at DATETIME,
      FOREIGN KEY (seller_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS site_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_cards_product_status ON cards(product_id, status);
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_seller_earnings_seller ON seller_earnings(seller_id);
    CREATE INDEX IF NOT EXISTS idx_orders_payment_status ON orders(payment_status);
    CREATE INDEX IF NOT EXISTS idx_orders_payment_ref ON orders(payment_ref);
    CREATE INDEX IF NOT EXISTS idx_cards_order_id ON cards(order_id);
    CREATE INDEX IF NOT EXISTS idx_seller_earnings_status ON seller_earnings(status);
  `);

  migrateDatabase(db);
  seedDefaultData(db);
  console.log('Base de données initialisée.');
  return Promise.resolve(db);
}

function migrateDatabase(db) {
  // Add document columns to seller_profiles if missing
  try {
    const spCols = db.prepare("PRAGMA table_info(seller_profiles)").all().map(c => c.name);
    if (!spCols.includes('id_doc_url')) {
      db.prepare("ALTER TABLE seller_profiles ADD COLUMN id_doc_url TEXT DEFAULT ''").run();
      console.log('Migration: id_doc_url ajouté à seller_profiles.');
    }
    if (!spCols.includes('address_doc_url')) {
      db.prepare("ALTER TABLE seller_profiles ADD COLUMN address_doc_url TEXT DEFAULT ''").run();
      console.log('Migration: address_doc_url ajouté à seller_profiles.');
    }
    if (!spCols.includes('contact_email')) {
      db.prepare("ALTER TABLE seller_profiles ADD COLUMN contact_email TEXT DEFAULT ''").run();
      console.log('Migration: contact_email ajouté à seller_profiles.');
    }
    if (!spCols.includes('withdrawal_pin')) {
      db.prepare("ALTER TABLE seller_profiles ADD COLUMN withdrawal_pin TEXT DEFAULT NULL").run();
      console.log('Migration: withdrawal_pin ajouté à seller_profiles.');
    }
  } catch(e) { console.error('Migration seller_profiles docs:', e.message); }

  // Add delivery_email/delivery_phone to orders if missing
  try {
    const orderCols = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
    if (!orderCols.includes('delivery_email')) {
      db.prepare("ALTER TABLE orders ADD COLUMN delivery_email TEXT DEFAULT ''").run();
    }
    if (!orderCols.includes('delivery_phone')) {
      db.prepare("ALTER TABLE orders ADD COLUMN delivery_phone TEXT DEFAULT ''").run();
    }
  } catch(e) { console.error('Migration orders delivery:', e.message); }

  // Create password_reset_tokens table if missing
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT NOT NULL UNIQUE,
        expires_at DATETIME NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `);
  } catch(e) { console.error('Migration password_reset_tokens:', e.message); }

  // Add seller_id column to products if it doesn't exist
  try {
    const cols = db.prepare("PRAGMA table_info(products)").all().map(c => c.name);
    if (!cols.includes('seller_id')) {
      db.prepare("ALTER TABLE products ADD COLUMN seller_id INTEGER REFERENCES users(id)").run();
      db.prepare("CREATE INDEX IF NOT EXISTS idx_products_seller ON products(seller_id)").run();
      console.log('Migration: seller_id ajouté à products.');
    } else {
      db.prepare("CREATE INDEX IF NOT EXISTS idx_products_seller ON products(seller_id)").run();
    }
  } catch(e) { console.error('Migration products:', e.message); }

  // Fix users role CHECK constraint to include 'seller' if needed
  // SQLite doesn't allow altering constraints, so we recreate the table if necessary
  try {
    const usersSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
    if (usersSql && usersSql.sql && !usersSql.sql.includes("'seller'")) {
      console.log('Migration: mise à jour contrainte role users...');
      db.exec(`
        PRAGMA foreign_keys = OFF;
        BEGIN;
        CREATE TABLE IF NOT EXISTS users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT UNIQUE NOT NULL,
          phone TEXT,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'client' CHECK(role IN ('client', 'admin', 'seller')),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO users_new SELECT * FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
        COMMIT;
        PRAGMA foreign_keys = ON;
      `);
      console.log('Migration users: contrainte role mise à jour.');
    }
  } catch(e) { console.error('Migration users constraint:', e.message); }

  // Ajouter seller_id aux cards
  try {
    const cardCols2 = db.prepare("PRAGMA table_info(cards)").all().map(c => c.name);
    if (!cardCols2.includes('seller_id')) {
      db.prepare("ALTER TABLE cards ADD COLUMN seller_id INTEGER").run();
      console.log('Migration: seller_id ajouté à cards.');
    }
    db.prepare("CREATE INDEX IF NOT EXISTS idx_cards_seller_status ON cards(seller_id, status)").run();
  } catch(e) { console.error('Migration cards seller_id:', e.message); }

  // Add PIN brute-force protection columns to seller_profiles
  try {
    const spCols2 = db.prepare("PRAGMA table_info(seller_profiles)").all().map(c => c.name);
    if (!spCols2.includes('pin_attempts')) {
      db.prepare("ALTER TABLE seller_profiles ADD COLUMN pin_attempts INTEGER NOT NULL DEFAULT 0").run();
      console.log('Migration: pin_attempts ajouté à seller_profiles.');
    }
    if (!spCols2.includes('pin_locked_until')) {
      db.prepare("ALTER TABLE seller_profiles ADD COLUMN pin_locked_until DATETIME DEFAULT NULL").run();
      console.log('Migration: pin_locked_until ajouté à seller_profiles.');
    }
  } catch(e) { console.error('Migration seller_profiles pin:', e.message); }

  // Add email_verified and token_version to users
  try {
    const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    if (!userCols.includes('email_verified')) {
      // DEFAULT 0 — new accounts must verify. Existing accounts set to 1 below.
      db.prepare("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0").run();
      // All existing accounts (created before email verification was added) are considered verified
      db.prepare("UPDATE users SET email_verified = 1 WHERE email_verified = 0").run();
      console.log('Migration: email_verified ajouté à users (existants marqués vérifiés).');
    }
    if (!userCols.includes('token_version')) {
      db.prepare("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0").run();
      console.log('Migration: token_version ajouté à users.');
    }
    if (!userCols.includes('login_attempts')) {
      db.prepare("ALTER TABLE users ADD COLUMN login_attempts INTEGER NOT NULL DEFAULT 0").run();
      console.log('Migration: login_attempts ajouté à users.');
    }
    if (!userCols.includes('login_locked_until')) {
      db.prepare("ALTER TABLE users ADD COLUMN login_locked_until DATETIME").run();
      console.log('Migration: login_locked_until ajouté à users.');
    }
    if (!userCols.includes('is_blocked')) {
      db.prepare("ALTER TABLE users ADD COLUMN is_blocked INTEGER NOT NULL DEFAULT 0").run();
      db.prepare("ALTER TABLE users ADD COLUMN blocked_reason TEXT").run();
      console.log('Migration: is_blocked / blocked_reason ajoutés à users.');
    }
  } catch(e) { console.error('Migration users email_verified/token_version:', e.message); }

  // Add promo_price and promo_request columns to products
  try {
    const prodCols = db.prepare("PRAGMA table_info(products)").all().map(c => c.name);
    if (!prodCols.includes('promo_price')) {
      db.prepare("ALTER TABLE products ADD COLUMN promo_price INTEGER DEFAULT NULL").run();
      console.log('Migration: promo_price ajouté à products.');
    }
    if (!prodCols.includes('promo_price_requested')) {
      db.prepare("ALTER TABLE products ADD COLUMN promo_price_requested INTEGER DEFAULT NULL").run();
      console.log('Migration: promo_price_requested ajouté à products.');
    }
    if (!prodCols.includes('promo_request_status')) {
      db.prepare("ALTER TABLE products ADD COLUMN promo_request_status TEXT DEFAULT NULL").run();
      console.log('Migration: promo_request_status ajouté à products.');
    }
    if (!prodCols.includes('promo_request_seller_id')) {
      db.prepare("ALTER TABLE products ADD COLUMN promo_request_seller_id INTEGER DEFAULT NULL").run();
      console.log('Migration: promo_request_seller_id ajouté à products.');
    }
  } catch(e) { console.error('Migration products promo_price:', e.message); }

  // seller_product_promos table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS seller_product_promos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        seller_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        promo_price INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(seller_id, product_id),
        FOREIGN KEY (seller_id) REFERENCES users(id),
        FOREIGN KEY (product_id) REFERENCES products(id)
      );
      CREATE INDEX IF NOT EXISTS idx_seller_product_promos ON seller_product_promos(product_id, status);
    `);
    console.log('Migration: seller_product_promos table OK.');
  } catch(e) { console.error('Migration seller_product_promos:', e.message); }

  // email_verification_tokens table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT NOT NULL UNIQUE,
        expires_at DATETIME NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `);
  } catch(e) { console.error('Migration email_verification_tokens:', e.message); }

  // Table logs admin
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS admin_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_id INTEGER NOT NULL,
        admin_email TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        details TEXT,
        ip TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } catch(e) { console.error('Migration admin_logs:', e.message); }

  try {
    const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    if (!userCols.includes('marketing_emails')) {
      db.prepare("ALTER TABLE users ADD COLUMN marketing_emails INTEGER NOT NULL DEFAULT 1").run();
      console.log('Migration: marketing_emails ajouté à users.');
    }
  } catch(e) { console.error('Migration users marketing_emails:', e.message); }

  // 2FA columns
  try {
    const userCols2 = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    if (!userCols2.includes('two_fa_secret')) {
      db.prepare("ALTER TABLE users ADD COLUMN two_fa_secret TEXT").run();
      console.log('Migration: two_fa_secret ajouté à users.');
    }
    if (!userCols2.includes('two_fa_enabled')) {
      db.prepare("ALTER TABLE users ADD COLUMN two_fa_enabled INTEGER NOT NULL DEFAULT 0").run();
      console.log('Migration: two_fa_enabled ajouté à users.');
    }
  } catch(e) { console.error('Migration users 2fa:', e.message); }

  // FCM tokens table (push notifications)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fcm_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT NOT NULL UNIQUE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  } catch(e) { console.error('Migration fcm_tokens:', e.message); }

  // Reset complet lancement propre v2 — supprime commandes + toutes les cartes (une seule fois)
  try {
    const resetKey = 'full_reset_launch_v2';
    const alreadyDone = db.prepare("SELECT value FROM site_settings WHERE key = ?").get(resetKey);
    if (!alreadyDone) {
      db.pragma('foreign_keys = OFF');
      db.prepare('DELETE FROM order_items').run();
      const ro = db.prepare('DELETE FROM orders').run();
      const rc = db.prepare('DELETE FROM cards').run();
      try { db.prepare('DELETE FROM seller_earnings').run(); } catch(e) {}
      try { db.prepare('DELETE FROM withdrawal_requests').run(); } catch(e) {}
      try { db.prepare('DELETE FROM refund_requests').run(); } catch(e) {}
      db.pragma('foreign_keys = ON');
      db.prepare("INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)").run(resetKey, '1');
      console.log(`[RESET] Lancement propre v2: ${ro.changes} commandes supprimées, ${rc.changes} cartes supprimées.`);
    }
  } catch(e) { console.error('Migration reset complet:', e.message); }

  // Purge old FCM tokens (Firebase project change — new SenderID 84378128568)
  try {
    const purgeKey = 'fcm_purge_v2_babicard689e8';
    const alreadyDone = db.prepare("SELECT value FROM site_settings WHERE key = ?").get(purgeKey);
    if (!alreadyDone) {
      const deleted = db.prepare('DELETE FROM fcm_tokens').run();
      db.prepare("INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)").run(purgeKey, '1');
      console.log(`[FCM] Purge anciens tokens (nouveau projet Firebase): ${deleted.changes} token(s) supprimé(s).`);
    }
  } catch(e) { console.error('Migration purge fcm_tokens:', e.message); }

  // Refund requests table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS refund_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL UNIQUE,
        user_id INTEGER NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        admin_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        processed_at DATETIME,
        FOREIGN KEY (order_id) REFERENCES orders(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
    `);
    console.log('Migration: refund_requests table OK.');
  } catch(e) { console.error('Migration refund_requests:', e.message); }

  // Product reviews table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
        comment TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(product_id, user_id),
        FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_product_reviews_product ON product_reviews(product_id);
    `);
    console.log('Migration: product_reviews table OK.');
  } catch(e) { console.error('Migration product_reviews:', e.message); }

  // Email OTP tokens table (remplace TOTP 2FA)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_otp_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        code TEXT NOT NULL,
        expires_at DATETIME NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS idx_email_otp_user ON email_otp_tokens(user_id, used);
    `);
  } catch(e) { console.error('Migration email_otp_tokens:', e.message); }

  // Promo codes table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS promo_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        discount_type TEXT NOT NULL CHECK(discount_type IN ('percent','fixed')),
        discount_value INTEGER NOT NULL,
        min_order_amount INTEGER NOT NULL DEFAULT 0,
        max_uses INTEGER DEFAULT NULL,
        uses_count INTEGER NOT NULL DEFAULT 0,
        expires_at DATETIME DEFAULT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_promo_codes_code ON promo_codes(code);
    `);
    console.log('Migration: promo_codes table OK.');
  } catch(e) { console.error('Migration promo_codes:', e.message); }

  // Promo code uses tracking
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS promo_code_uses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        promo_code_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        order_id INTEGER,
        discount_amount INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(promo_code_id, user_id),
        FOREIGN KEY (promo_code_id) REFERENCES promo_codes(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
    `);
  } catch(e) { console.error('Migration promo_code_uses:', e.message); }

  // orders promo columns
  try {
    const orderCols = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
    if (!orderCols.includes('promo_code_id')) {
      db.prepare("ALTER TABLE orders ADD COLUMN promo_code_id INTEGER DEFAULT NULL").run();
      db.prepare("ALTER TABLE orders ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0").run();
      console.log('Migration: promo columns ajoutés à orders.');
    }
  } catch(e) { console.error('Migration orders promo:', e.message); }

  // code_hash column on cards (pour détecter les doublons malgré le chiffrement)
  try {
    const cardCols = db.prepare("PRAGMA table_info(cards)").all().map(c => c.name);
    if (!cardCols.includes('code_hash')) {
      db.prepare("ALTER TABLE cards ADD COLUMN code_hash TEXT DEFAULT NULL").run();
      db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_code_hash ON cards(code_hash) WHERE code_hash IS NOT NULL").run();
      console.log('Migration: code_hash ajouté à cards.');
    }
  } catch(e) { console.error('Migration cards code_hash:', e.message); }

  // Avatar column for users
  try {
    const userColsAv = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    if (!userColsAv.includes('avatar')) {
      db.prepare("ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT NULL").run();
      console.log('Migration: avatar ajouté à users.');
    }
  } catch(e) { console.error('Migration users avatar:', e.message); }

  // Abandoned cart reminder + review sent tracking on orders
  try {
    const orderCols2 = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
    if (!orderCols2.includes('reminder_sent')) {
      db.prepare("ALTER TABLE orders ADD COLUMN reminder_sent INTEGER NOT NULL DEFAULT 0").run();
    }
    if (!orderCols2.includes('review_sent')) {
      db.prepare("ALTER TABLE orders ADD COLUMN review_sent INTEGER NOT NULL DEFAULT 0").run();
    }
    if (!orderCols2.includes('resend_count')) {
      db.prepare("ALTER TABLE orders ADD COLUMN resend_count INTEGER NOT NULL DEFAULT 0").run();
    }
  } catch(e) { console.error('Migration orders reminder/review:', e.message); }

  // Prix de revient par produit
  try {
    const productCols = db.prepare("PRAGMA table_info(products)").all().map(c => c.name);
    if (!productCols.includes('cost_price')) {
      db.prepare("ALTER TABLE products ADD COLUMN cost_price INTEGER NOT NULL DEFAULT 0").run();
      console.log('Migration: cost_price ajouté à products.');
    }
  } catch(e) { console.error('Migration products cost_price:', e.message); }

  // Stock notifications table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS stock_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        email TEXT NOT NULL,
        notified INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(product_id, user_id),
        FOREIGN KEY (product_id) REFERENCES products(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
    `);
  } catch(e) { console.error('Migration stock_notifications:', e.message); }

  // Index supplémentaires pour performance
  try {
    db.prepare("CREATE INDEX IF NOT EXISTS idx_orders_delivery_status ON orders(delivery_status)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_users_email_verified ON users(email_verified)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_otp_expires ON email_otp_tokens(expires_at)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_verification_tokens_expires ON email_verification_tokens(expires_at)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_password_reset_expires ON password_reset_tokens(expires_at)").run();
  } catch(e) { console.error('Migration index supplémentaires:', e.message); }

  // Nettoyage automatique des tokens expirés (email vérification, OTP, reset password)
  try {
    const cleanVerif = db.prepare("DELETE FROM email_verification_tokens WHERE expires_at < datetime('now', '-1 day')").run();
    const cleanOtp   = db.prepare("DELETE FROM email_otp_tokens WHERE expires_at < datetime('now', '-1 day')").run();
    const cleanReset = db.prepare("DELETE FROM password_reset_tokens WHERE expires_at < datetime('now', '-1 day')").run();
    const total = cleanVerif.changes + cleanOtp.changes + cleanReset.changes;
    if (total > 0) console.log(`[DB] Nettoyage tokens expirés: ${total} supprimé(s).`);
  } catch(e) { console.error('Migration nettoyage tokens:', e.message); }

  // seller_earnings : ajouter 'reversed' au CHECK (les anciennes bases ne l'acceptent pas →
  // les remboursements qui annulent les gains vendeur échouaient avec CHECK constraint failed)
  try {
    const tbl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'seller_earnings'").get();
    if (tbl && !tbl.sql.includes("'reversed'")) {
      db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.prepare(`
            CREATE TABLE seller_earnings_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              seller_id INTEGER NOT NULL,
              order_id INTEGER NOT NULL,
              order_item_id INTEGER NOT NULL,
              sale_amount INTEGER NOT NULL,
              commission_amount INTEGER NOT NULL,
              net_amount INTEGER NOT NULL,
              status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','available','withdrawn','reversed')),
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              FOREIGN KEY (seller_id) REFERENCES users(id),
              FOREIGN KEY (order_id) REFERENCES orders(id)
            )
          `).run();
          db.prepare(`
            INSERT INTO seller_earnings_new (id, seller_id, order_id, order_item_id, sale_amount, commission_amount, net_amount, status, created_at)
            SELECT id, seller_id, order_id, order_item_id, sale_amount, commission_amount, net_amount, status, created_at FROM seller_earnings
          `).run();
          db.prepare('DROP TABLE seller_earnings').run();
          db.prepare('ALTER TABLE seller_earnings_new RENAME TO seller_earnings').run();
          db.prepare('CREATE INDEX IF NOT EXISTS idx_seller_earnings_seller ON seller_earnings(seller_id)').run();
          db.prepare('CREATE INDEX IF NOT EXISTS idx_seller_earnings_status ON seller_earnings(status)').run();
        })();
        console.log("Migration: seller_earnings — statut 'reversed' ajouté.");
      } finally {
        db.pragma('foreign_keys = ON');
      }
    }
  } catch(e) { console.error('Migration seller_earnings reversed:', e.message); }

  // Secours 2026-12-11 : 2FA TOTP activée sur le compte admin principal sans action du propriétaire
  // → désactivation unique + invalidation de toutes les sessions admin + liste des admins dans les logs
  try {
    const key = 'admin_2fa_reset_2026_12_11';
    const done = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(key);
    if (!done) {
      const admin = db.prepare("SELECT id, two_fa_enabled FROM users WHERE email = 'babicardci@gmail.com'").get();
      if (admin) {
        db.prepare('UPDATE users SET two_fa_enabled = 0, two_fa_secret = NULL, login_attempts = 0, login_locked_until = NULL WHERE id = ?').run(admin.id);
        console.warn(`[SECURITE] 2FA du compte admin principal réinitialisée (était activée : ${admin.two_fa_enabled ? 'OUI' : 'non'}).`);
      }
      const r = db.prepare("UPDATE users SET token_version = token_version + 1 WHERE role = 'admin'").run();
      console.warn(`[SECURITE] ${r.changes} session(s) admin invalidée(s).`);
      const admins = db.prepare("SELECT id, email, created_at, two_fa_enabled FROM users WHERE role = 'admin' ORDER BY id").all();
      console.warn(`[SECURITE] Comptes admin (${admins.length}) :`);
      for (const a of admins) console.warn(`[SECURITE]   #${a.id} ${a.email} — créé le ${a.created_at}${a.two_fa_enabled ? ' — 2FA active' : ''}`);
      db.prepare('INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)').run(key, new Date().toISOString());
    }
  } catch (e) { console.error('Migration reset 2FA admin:', e.message); }

  // Essais de connexion (limitation par compte + IP)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS login_failures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      ip TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_login_failures_user ON login_failures(user_id, created_at);`);
    db.prepare('DELETE FROM login_failures WHERE created_at < ?').run(new Date(Date.now() - 24 * 3600 * 1000).toISOString());
    // L'ancien verrouillage global (par compte) n'est plus utilisé : on lève les blocages en cours
    db.prepare('UPDATE users SET login_attempts = 0, login_locked_until = NULL WHERE login_locked_until IS NOT NULL OR login_attempts > 0').run();
  } catch (e) { console.error('Migration login_failures:', e.message); }

  // Blocage des comptes à email jetable (à chaque démarrage, pour couvrir les domaines ajoutés)
  // Épargnés : admins, comptes débloqués manuellement, clients ayant déjà payé, vendeurs approuvés
  try {
    const { isDisposableEmail } = require('../services/disposable-domains');
    const candidates = db.prepare(`
      SELECT u.id, u.email, u.role,
        (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id AND o.payment_status = 'paid') AS paid_orders,
        (SELECT status FROM seller_profiles sp WHERE sp.user_id = u.id) AS seller_status
      FROM users u
      WHERE u.is_blocked = 0 AND u.role != 'admin' AND COALESCE(u.blocked_reason, '') != 'debloque_admin'
    `).all().filter(u => isDisposableEmail(u.email));
    const block = db.prepare(`UPDATE users SET is_blocked = 1, blocked_reason = 'email_jetable',
      token_version = token_version + 1 WHERE id = ?`);
    let blocked = 0;
    for (const u of candidates) {
      if (u.paid_orders > 0 || u.seller_status === 'approved') {
        console.warn(`[SECURITE] Email jetable NON bloqué (à vérifier) : #${u.id} ${u.email} — ${u.paid_orders} commande(s) payée(s)${u.seller_status ? ', vendeur ' + u.seller_status : ''}`);
        continue;
      }
      block.run(u.id);
      blocked++;
      console.warn(`[SECURITE] Compte bloqué (email jetable) : #${u.id} ${u.email}`);
    }
    if (blocked) console.warn(`[SECURITE] ${blocked} compte(s) à email jetable bloqué(s).`);
  } catch (e) { console.error('Blocage emails jetables:', e.message); }

  console.log('Migration vérifiée.');
}

function seedDefaultData(db) {
  // Migrer l'ancien compte admin si nécessaire
  const oldAdmin = db.prepare('SELECT id FROM users WHERE email = ?').get('admin@giftcardci.com');
  if (oldAdmin) {
    db.prepare('UPDATE users SET email = ?, name = ? WHERE email = ?').run('babicardci@gmail.com', 'Administrateur', 'admin@giftcardci.com');
    console.log('Admin: email migré → babicardci@gmail.com');
  }

  const adminExists = db.prepare('SELECT id, role FROM users WHERE email = ?').get('babicardci@gmail.com');
  if (!adminExists) {
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword) {
      console.error('FATAL: ADMIN_PASSWORD environment variable is not set. Cannot create admin account.');
      process.exit(1);
    }
    const hash = bcrypt.hashSync(adminPassword, 10);
    db.prepare(`INSERT OR IGNORE INTO users (name, email, phone, password_hash, role, email_verified) VALUES (?, ?, ?, ?, ?, 1)`).run('Administrateur', 'babicardci@gmail.com', '+2250708598080', hash, 'admin');
    console.log('Admin créé: babicardci@gmail.com');
  } else if (adminExists.role !== 'admin') {
    db.prepare('UPDATE users SET role = ? WHERE email = ?').run('admin', 'babicardci@gmail.com');
    console.log('Admin: rôle corrigé → admin');
  }
  // Ensure admin account is always email_verified
  db.prepare('UPDATE users SET email_verified = 1 WHERE email = ? AND (email_verified IS NULL OR email_verified != 1)').run('babicardci@gmail.com');

  const productCount = db.prepare('SELECT COUNT(*) as count FROM products WHERE seller_id IS NULL').get();
  if (!productCount || productCount.count === 0) {
    const products = [
      { name: 'iTunes Gift Card 5$', description: 'Carte cadeau iTunes / App Store valable aux USA.', category: 'apple', price: 3200, denomination: '5$', platform: 'iTunes / App Store' },
      { name: 'iTunes Gift Card 10$', description: 'Carte cadeau iTunes / App Store valable aux USA.', category: 'apple', price: 6200, denomination: '10$', platform: 'iTunes / App Store' },
      { name: 'iTunes Gift Card 25$', description: 'Carte cadeau iTunes / App Store valable aux USA.', category: 'apple', price: 15200, denomination: '25$', platform: 'iTunes / App Store' },
      { name: 'PSN Card 10$', description: 'PlayStation Network Gift Card.', category: 'playstation', price: 6500, denomination: '10$', platform: 'PlayStation Network' },
      { name: 'PSN Card 20$', description: 'PlayStation Network Gift Card.', category: 'playstation', price: 12500, denomination: '20$', platform: 'PlayStation Network' },
      { name: 'PSN Card 50$', description: 'PlayStation Network Gift Card.', category: 'playstation', price: 30500, denomination: '50$', platform: 'PlayStation Network' },
      { name: 'Xbox Gift Card 10$', description: 'Microsoft Xbox Gift Card.', category: 'xbox', price: 6500, denomination: '10$', platform: 'Xbox / Microsoft Store' },
      { name: 'Xbox Gift Card 25$', description: 'Microsoft Xbox Gift Card.', category: 'xbox', price: 15500, denomination: '25$', platform: 'Xbox / Microsoft Store' },
      { name: 'Google Play 10$', description: 'Google Play Gift Card.', category: 'google', price: 6200, denomination: '10$', platform: 'Google Play Store' },
      { name: 'Google Play 25$', description: 'Google Play Gift Card.', category: 'google', price: 15200, denomination: '25$', platform: 'Google Play Store' },
      { name: 'Steam Wallet 10$', description: 'Carte Steam Wallet.', category: 'steam', price: 6500, denomination: '10$', platform: 'Steam' },
      { name: 'Steam Wallet 20$', description: 'Carte Steam Wallet.', category: 'steam', price: 12500, denomination: '20$', platform: 'Steam' },
      { name: 'Netflix Gift Card 30$', description: 'Carte cadeau Netflix.', category: 'netflix', price: 19000, denomination: '30$', platform: 'Netflix' },
      { name: 'Amazon Gift Card 10$', description: 'Carte cadeau Amazon.', category: 'amazon', price: 6500, denomination: '10$', platform: 'Amazon' }
    ];
    const insert = db.prepare(`INSERT INTO products (name, description, category, image_url, price, denomination, platform, stock_count, is_active, seller_id) VALUES (?, ?, ?, '', ?, ?, ?, 0, 1, NULL)`);
    for (const p of products) insert.run(p.name, p.description, p.category, p.price, p.denomination, p.platform);
    console.log(`${products.length} produits créés.`);
  }
}

module.exports = { getDb, initializeDatabase };
