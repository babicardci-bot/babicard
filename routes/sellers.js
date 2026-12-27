const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { getDb } = require('../database/db');
const { authenticateToken, requireSeller } = require('../middleware/auth');
const { sendWithdrawalRequestEmail } = require('../services/email');
const { encrypt } = require('../services/encryption');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

// Codes / PIN / séries de cartes : caractères imprimables sans < > " ' ` (1 à 200)
const SAFE_CODE = /^[^<>"'`\x00-\x1f]{1,200}$/;

// Cache PRAGMA table_info — évite de l'exécuter à chaque requête
let _cardColsCache = null;
function getCardCols() {
  if (!_cardColsCache) _cardColsCache = getDb().prepare("PRAGMA table_info(cards)").all().map(c => c.name);
  return _cardColsCache;
}

// Multer — seller document upload (one file at a time)
const persistentBaseS = process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : null;
const docUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = persistentBaseS
        ? path.join(persistentBaseS, 'uploads/seller-docs')
        : path.join(__dirname, '../public/uploads/seller-docs');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      // UUID-based filename to prevent path traversal
      const uuidv4 = () => require('crypto').randomUUID();
      const mimeToExt = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' };
      const ext = mimeToExt[file.mimetype] || '.jpg';
      cb(null, `seller_doc_${uuidv4()}${ext}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Format non accepté. JPG, PNG, WEBP ou PDF uniquement.'));
  }
});

// POST /api/sellers/upload-doc — Upload a single document file, returns URL
router.post('/upload-doc', authenticateToken, (req, res) => {
  docUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu.' });

    // Vérification magic bytes
    const filePath = req.file.path;
    const buf = Buffer.alloc(8);
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buf, 0, 8, 0);
    } catch (e) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Impossible de lire le fichier.' });
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch(_) {}
    }
    const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    const isPng  = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
    const isWebp = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8-4] === 0x57;
    const isPdf  = buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
    if (!isJpeg && !isPng && !isWebp && !isPdf) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Contenu du fichier invalide. JPG, PNG, WEBP ou PDF uniquement.' });
    }

    res.json({ url: `/uploads/seller-docs/${req.file.filename}` });
  });
});

// POST /api/sellers/apply - Apply to become a seller (JSON body + pre-uploaded doc URLs)
router.post('/apply', authenticateToken, (req, res) => {
  try {
    const { shop_name, description, wave_number, orange_number, contact_email, id_doc_url, address_doc_url } = req.body;
    const db = getDb();

    if (!shop_name || typeof shop_name !== 'string' || shop_name.trim().length < 3) {
      return res.status(400).json({ error: 'Le nom de la boutique doit contenir au moins 3 caractères.' });
    }
    if (/[<>"'`{}]/.test(shop_name) || shop_name.trim().length > 60 || (description && /[<>]/.test(String(description)))) {
      return res.status(400).json({ error: 'Nom de boutique ou description invalide (caractères spéciaux interdits, 60 caractères max pour le nom).' });
    }
    if (!contact_email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact_email.trim())) {
      return res.status(400).json({ error: 'Une adresse email de contact valide est obligatoire.' });
    }
    if (!id_doc_url) {
      return res.status(400).json({ error: 'La pièce d\'identité (CNI ou passeport) est obligatoire.' });
    }
    // Seuls les chemins produits par /upload-doc sont acceptés (anti-injection dans l'admin)
    const DOC_URL = /^\/uploads\/seller-docs\/seller_doc_[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/;
    if (!DOC_URL.test(String(id_doc_url)) || (address_doc_url && !DOC_URL.test(String(address_doc_url)))) {
      return res.status(400).json({ error: 'Document invalide. Veuillez le téléverser à nouveau.' });
    }
    const existing = db.prepare('SELECT id FROM seller_profiles WHERE user_id = ?').get(req.user.id);
    if (existing) {
      return res.status(409).json({ error: 'Vous avez déjà soumis une demande vendeur.' });
    }

    const shopExists = db.prepare('SELECT id FROM seller_profiles WHERE shop_name = ?').get(shop_name.trim());
    if (shopExists) {
      return res.status(409).json({ error: 'Ce nom de boutique est déjà pris.' });
    }

    db.prepare(`
      INSERT INTO seller_profiles (user_id, shop_name, description, wave_number, orange_number, contact_email, id_doc_url, address_doc_url, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(req.user.id, shop_name.trim(), description || '', wave_number || '', orange_number || '', contact_email.trim(), id_doc_url, address_doc_url || '');

    res.status(201).json({ message: "Demande vendeur soumise avec succès. En attente de validation par l'administrateur." });
  } catch (err) {
    console.error('Erreur apply seller:', err);
    res.status(500).json({ error: 'Erreur lors de la soumission.' });
  }
});

// GET /api/sellers/me - Get my seller profile
router.get('/me', authenticateToken, (req, res) => {
  try {
    const db = getDb();
    const profile = db.prepare(`
      SELECT sp.*, u.name, u.email, u.phone
      FROM seller_profiles sp
      JOIN users u ON sp.user_id = u.id
      WHERE sp.user_id = ?
    `).get(req.user.id);

    if (!profile) {
      return res.status(404).json({ error: 'Profil vendeur non trouvé.' });
    }

    // Stats — codes ajoutés par ce vendeur (défensif si seller_id absent)
    let productsCount = { my_available_cards: 0, my_sold_cards: 0 };
    try {
      productsCount = db.prepare(`
        SELECT
          COUNT(CASE WHEN status = 'available' THEN 1 END) as my_available_cards,
          COUNT(CASE WHEN status = 'sold' THEN 1 END) as my_sold_cards
        FROM cards WHERE seller_id = ?
      `).get(req.user.id);
    } catch(e) { /* seller_id column not yet migrated */ }

    const earningsStats = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status != 'pending' THEN net_amount ELSE 0 END), 0) as total_earnings,
        COALESCE(SUM(CASE WHEN status = 'available' THEN net_amount ELSE 0 END), 0) as gross_available,
        COALESCE(SUM(CASE WHEN status = 'withdrawn' THEN net_amount ELSE 0 END), 0) as withdrawn_total,
        COUNT(DISTINCT CASE WHEN id IS NOT NULL THEN order_id END) as total_sales
      FROM seller_earnings WHERE seller_id = ?
    `).get(req.user.id);

    const stats = { ...productsCount, ...earningsStats };

    // Déduire les retraits en cours (pending + approved) du solde disponible
    const pendingWithdrawals = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM withdrawal_requests
      WHERE seller_id = ? AND status IN ('pending', 'approved')
    `).get(req.user.id).total;

    stats.available_balance = Math.max(0, stats.gross_available - pendingWithdrawals);
    stats.pending_withdrawal = pendingWithdrawals;
    delete stats.gross_available;

    // Don't expose the PIN hash to the frontend
    const { withdrawal_pin, ...safeProfile } = profile;
    safeProfile.has_withdrawal_pin = !!withdrawal_pin;

    res.json({ profile: safeProfile, stats });
  } catch (err) {
    console.error('Erreur seller me:', err);
    res.status(500).json({ error: 'Erreur chargement profil.' });
  }
});

// PUT /api/sellers/me - Update seller profile
router.put('/me', authenticateToken, requireSeller, (req, res) => {
  try {
    const { description, wave_number, orange_number, logo_url } = req.body;

    // Validate phone numbers
    if (wave_number && !/^[\d\s\-\+\(\)]{8,20}$/.test(wave_number)) {
      return res.status(400).json({ error: 'Numéro Wave invalide.' });
    }
    if (orange_number && !/^[\d\s\-\+\(\)]{8,20}$/.test(orange_number)) {
      return res.status(400).json({ error: 'Numéro Orange Money invalide.' });
    }
    // Validate description length
    if (description && description.length > 1000) {
      return res.status(400).json({ error: 'Description trop longue (max 1000 caractères).' });
    }
    // Validate logo URL if provided
    if (logo_url) {
      try { new URL(logo_url); } catch { return res.status(400).json({ error: 'URL logo invalide.' }); }
    }

    const db = getDb();

    db.prepare(`
      UPDATE seller_profiles SET description = ?, wave_number = ?, orange_number = ?, logo_url = ?
      WHERE user_id = ?
    `).run(description || '', wave_number || '', orange_number || '', logo_url || '', req.user.id);

    res.json({ message: 'Profil mis à jour.' });
  } catch (err) {
    res.status(500).json({ error: 'Erreur mise à jour profil.' });
  }
});

// GET /api/sellers/products - Produits admin disponibles pour ajouter des codes
router.get('/products', authenticateToken, requireSeller, (req, res) => {
  try {
    const db = getDb();
    // Vérifier si seller_id existe sur cards
    const cardCols = getCardCols();
    const hasSellerCol = cardCols.includes('seller_id');

    const query = hasSellerCol
      ? `SELECT p.*,
          (SELECT COUNT(*) FROM cards WHERE product_id = p.id AND status = 'available') as available_cards,
          (SELECT COUNT(*) FROM cards WHERE product_id = p.id AND status = 'available' AND seller_id = ?) as my_available_cards,
          (SELECT COUNT(*) FROM cards WHERE product_id = p.id AND status = 'sold' AND seller_id = ?) as my_sold_cards,
          spp.promo_price as my_promo_requested,
          spp.status as my_promo_status
         FROM products p
         LEFT JOIN seller_product_promos spp ON spp.product_id = p.id AND spp.seller_id = ?
         WHERE p.seller_id IS NULL AND p.is_active = 1 ORDER BY p.name ASC`
      : `SELECT p.*,
          (SELECT COUNT(*) FROM cards WHERE product_id = p.id AND status = 'available') as available_cards,
          0 as my_available_cards, 0 as my_sold_cards,
          NULL as my_promo_requested, NULL as my_promo_status
         FROM products p WHERE p.seller_id IS NULL AND p.is_active = 1 ORDER BY p.name ASC`;

    const products = hasSellerCol
      ? db.prepare(query).all(req.user.id, req.user.id, req.user.id)
      : db.prepare(query).all();

    res.json({ products });
  } catch (err) {
    console.error('Erreur seller products:', err);
    res.status(500).json({ error: 'Erreur chargement produits.' });
  }
});

// POST /api/sellers/products - Désactivé, seul l'admin peut créer des produits
router.post('/products', authenticateToken, requireSeller, (req, res) => {
  res.status(403).json({ error: 'La création de produits est réservée à l\'administrateur.' });
});

// PUT /api/sellers/products/:id - Désactivé, seul l'admin peut modifier les produits
router.put('/products/:id', authenticateToken, requireSeller, (req, res) => {
  return res.status(403).json({ error: 'La modification de produits est réservée à l\'administrateur.' });
});

// POST /api/sellers/products/:id/request-promo — Seller proposes a promo price
router.post('/products/:id/request-promo', authenticateToken, requireSeller, (req, res) => {
  try {
    const { promo_price } = req.body;
    const db = getDb();

    const product = db.prepare('SELECT * FROM products WHERE id = ? AND seller_id IS NULL AND is_active = 1').get(req.params.id);
    if (!product) return res.status(404).json({ error: 'Produit non trouvé.' });

    if (!promo_price || parseInt(promo_price) <= 0) {
      db.prepare('DELETE FROM seller_product_promos WHERE seller_id = ? AND product_id = ?').run(req.user.id, req.params.id);
      return res.json({ message: 'Demande de promotion annulée.' });
    }

    const requested = parseInt(promo_price);
    if (requested >= product.price) {
      return res.status(400).json({ error: 'Le prix promo doit être inférieur au prix normal.' });
    }
    if (requested < 100) {
      return res.status(400).json({ error: 'Le prix promo minimum est 100 FCFA.' });
    }

    db.prepare(`
      INSERT INTO seller_product_promos (seller_id, product_id, promo_price, status, updated_at)
      VALUES (?, ?, ?, 'pending', CURRENT_TIMESTAMP)
      ON CONFLICT(seller_id, product_id) DO UPDATE SET
        promo_price = excluded.promo_price,
        status = 'pending',
        updated_at = CURRENT_TIMESTAMP
    `).run(req.user.id, req.params.id, requested);

    res.json({ message: "Demande de promotion soumise. L'administrateur va examiner votre proposition." });
  } catch (err) {
    console.error('Erreur request-promo:', err);
    res.status(500).json({ error: 'Erreur lors de la soumission.' });
  }
});

// DELETE /api/sellers/products/:id/request-promo — Cancel promo request
router.delete('/products/:id/request-promo', authenticateToken, requireSeller, (req, res) => {
  try {
    const db = getDb();
    const promo = db.prepare('SELECT * FROM seller_product_promos WHERE seller_id = ? AND product_id = ?').get(req.user.id, req.params.id);
    if (!promo) return res.status(404).json({ error: 'Aucune demande trouvée.' });
    db.prepare('DELETE FROM seller_product_promos WHERE seller_id = ? AND product_id = ?').run(req.user.id, req.params.id);
    res.json({ message: 'Demande annulée.' });
  } catch (err) {
    res.status(500).json({ error: 'Erreur.' });
  }
});


// POST /api/sellers/cards/bulk - Add cards to own product
router.post('/cards/bulk', authenticateToken, requireSeller, (req, res) => {
  try {
    const { product_id, cards } = req.body;
    const db = getDb();

    if (!product_id || !cards || !Array.isArray(cards) || cards.length === 0) {
      return res.status(400).json({ error: 'product_id et tableau de cartes requis.' });
    }

    // Produits admin (seller_id IS NULL) accessibles aux vendeurs
    const product = db.prepare('SELECT * FROM products WHERE id = ? AND seller_id IS NULL AND is_active = 1').get(product_id);
    if (!product) return res.status(404).json({ error: 'Produit non trouvé ou non autorisé.' });

    const cardCols = getCardCols();
    const hasSellerCol = true;
    const hasCodeHash = cardCols.includes('code_hash');
    const insertCard = hasSellerCol
      ? db.prepare(`INSERT INTO cards (product_id, seller_id, code, pin, serial, status${hasCodeHash ? ', code_hash' : ''}) VALUES (?, ?, ?, ?, ?, 'available'${hasCodeHash ? ', ?' : ''})`)
      : db.prepare(`INSERT INTO cards (product_id, code, pin, serial, status${hasCodeHash ? ', code_hash' : ''}) VALUES (?, ?, ?, ?, 'available'${hasCodeHash ? ', ?' : ''})`);
    const insertMany = db.transaction((cards) => {
      let inserted = 0, skipped = 0;
      for (const card of cards) {
        if (!card.code || typeof card.code !== 'string' || !card.code.trim()) { skipped++; continue; }
        // Anti-XSS : les codes sont affichés aux acheteurs — refuser les caractères HTML/JS
        if (!SAFE_CODE.test(card.code.trim()) || (card.pin && !SAFE_CODE.test(String(card.pin))) || (card.serial && !SAFE_CODE.test(String(card.serial)))) { skipped++; continue; }
        try {
          const codeHash = hasCodeHash ? crypto.createHash('sha256').update(card.code.toUpperCase().trim()).digest('hex') : undefined;
          if (hasSellerCol) {
            hasCodeHash
              ? insertCard.run(product_id, req.user.id, encrypt(card.code.trim()), card.pin ? encrypt(card.pin) : null, card.serial ? encrypt(card.serial) : null, codeHash)
              : insertCard.run(product_id, req.user.id, encrypt(card.code.trim()), card.pin ? encrypt(card.pin) : null, card.serial ? encrypt(card.serial) : null);
          } else {
            hasCodeHash
              ? insertCard.run(product_id, encrypt(card.code.trim()), card.pin ? encrypt(card.pin) : null, card.serial ? encrypt(card.serial) : null, codeHash)
              : insertCard.run(product_id, encrypt(card.code.trim()), card.pin ? encrypt(card.pin) : null, card.serial ? encrypt(card.serial) : null);
          }
          inserted++;
        }
        catch(e) {
          if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || (e.message && e.message.includes('UNIQUE constraint'))) {
            skipped++;
          } else {
            skipped++;
          }
        }
      }
      return { inserted, skipped };
    });

    const result = insertMany(cards);
    const stockCount = db.prepare('SELECT COUNT(*) as count FROM cards WHERE product_id = ? AND status = ?').get(product_id, 'available').count;
    db.prepare('UPDATE products SET stock_count = ? WHERE id = ?').run(stockCount, product_id);

    res.status(201).json({ message: `${result.inserted} carte(s) ajoutée(s). ${result.skipped} ignorée(s).`, inserted: result.inserted, total_stock: stockCount });
  } catch (err) {
    console.error('Erreur seller bulk cards:', err);
    res.status(500).json({ error: 'Erreur ajout cartes.' });
  }
});

// GET /api/sellers/sales - My sales (order items with my products)
router.get('/sales', authenticateToken, requireSeller, (req, res) => {
  try {
    const db = getDb();
    const { page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const sales = db.prepare(`
      SELECT oi.*, o.created_at as order_date, o.payment_status, o.payment_method,
        p.name as product_name, p.platform, p.denomination,
        u.name as buyer_name,
        se.net_amount, se.commission_amount, se.status as earning_status
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      JOIN products p ON oi.product_id = p.id
      JOIN users u ON o.user_id = u.id
      LEFT JOIN seller_earnings se ON se.order_item_id = oi.id AND se.sale_amount > 0
      LEFT JOIN cards c ON oi.card_id = c.id
      WHERE se.seller_id = ?
      ORDER BY o.created_at DESC
      LIMIT ? OFFSET ?
    `).all(req.user.id, parseInt(limit), offset);

    const total = db.prepare(`
      SELECT COUNT(*) as count FROM order_items oi
      LEFT JOIN seller_earnings se ON se.order_item_id = oi.id AND se.sale_amount > 0
      WHERE se.seller_id = ?
    `).get(req.user.id).count;

    res.json({ sales, total, page: parseInt(page) });
  } catch (err) {
    res.status(500).json({ error: 'Erreur chargement ventes.' });
  }
});

// GET /api/sellers/earnings - Earnings summary
router.get('/earnings', authenticateToken, requireSeller, (req, res) => {
  try {
    const db = getDb();

    const raw = db.prepare(`
      SELECT
        COALESCE(SUM(net_amount), 0) as total_earned,
        COALESCE(SUM(CASE WHEN status = 'available' THEN net_amount ELSE 0 END), 0) as gross_available,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN net_amount ELSE 0 END), 0) as pending_balance,
        COALESCE(SUM(CASE WHEN status = 'withdrawn' THEN net_amount ELSE 0 END), 0) as total_withdrawn,
        COUNT(*) as total_transactions
      FROM seller_earnings WHERE seller_id = ?
    `).get(req.user.id);

    // Déduire les retraits en cours du solde disponible
    const pendingWd = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM withdrawal_requests
      WHERE seller_id = ? AND status IN ('pending', 'approved')
    `).get(req.user.id).total;

    const summary = {
      ...raw,
      available_balance: Math.max(0, raw.gross_available - pendingWd),
      pending_withdrawal: pendingWd
    };
    delete summary.gross_available;

    const recent = db.prepare(`
      SELECT se.*, o.payment_method, p.name as product_name
      FROM seller_earnings se
      JOIN orders o ON se.order_id = o.id
      JOIN order_items oi ON se.order_item_id = oi.id
      JOIN products p ON oi.product_id = p.id
      WHERE se.seller_id = ?
      ORDER BY se.created_at DESC LIMIT 20
    `).all(req.user.id);

    res.json({ summary, recent });
  } catch (err) {
    res.status(500).json({ error: 'Erreur chargement gains.' });
  }
});

// POST /api/sellers/set-pin - Set or change withdrawal PIN
router.post('/set-pin', authenticateToken, requireSeller, async (req, res) => {
  try {
    const { pin, current_pin } = req.body;
    const db = getDb();

    if (!pin || !/^\d{4,6}$/.test(pin)) {
      return res.status(400).json({ error: 'Le code secret doit contenir entre 4 et 6 chiffres.' });
    }

    const profile = db.prepare('SELECT withdrawal_pin FROM seller_profiles WHERE user_id = ?').get(req.user.id);
    if (!profile) return res.status(404).json({ error: 'Profil introuvable.' });

    // If a PIN already exists, require the current one
    if (profile.withdrawal_pin) {
      if (!current_pin) return res.status(400).json({ error: 'Entrez votre code secret actuel pour le modifier.' });
      // Même compteur que les retraits : sinon cette route permettrait de deviner le PIN sans limite
      const reserved = db.prepare(`
        UPDATE seller_profiles SET pin_attempts = COALESCE(pin_attempts, 0) + 1
        WHERE user_id = ? AND (pin_locked_until IS NULL OR pin_locked_until <= ?)
        RETURNING pin_attempts
      `).get(req.user.id, new Date().toISOString());
      if (!reserved) return res.status(429).json({ error: 'Trop de tentatives incorrectes. Réessayez plus tard.' });
      const lock = () => db.prepare('UPDATE seller_profiles SET pin_attempts = 0, pin_locked_until = ? WHERE user_id = ?')
        .run(new Date(Date.now() + 60 * 60 * 1000).toISOString(), req.user.id);
      if (reserved.pin_attempts > 3) { lock(); return res.status(429).json({ error: 'Trop de tentatives incorrectes. Compte bloqué 1h.' }); }
      const valid = await bcrypt.compare(String(current_pin), profile.withdrawal_pin);
      if (!valid) {
        if (reserved.pin_attempts >= 3) { lock(); return res.status(429).json({ error: 'Trop de tentatives incorrectes. Compte bloqué 1h.' }); }
        return res.status(400).json({ error: 'Code secret actuel incorrect.' });
      }
      db.prepare('UPDATE seller_profiles SET pin_attempts = 0, pin_locked_until = NULL WHERE user_id = ?').run(req.user.id);
    }

    const hashed = await bcrypt.hash(pin, 10);
    db.prepare('UPDATE seller_profiles SET withdrawal_pin = ? WHERE user_id = ?').run(hashed, req.user.id);

    res.json({ message: 'Code secret de retrait enregistré avec succès.' });
  } catch(err) {
    console.error('Erreur set-pin:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/sellers/withdraw - Request withdrawal
router.post('/withdraw', authenticateToken, requireSeller, async (req, res) => {
  try {
    const { amount, payment_method, payment_number, withdrawal_pin } = req.body;
    const db = getDb();

    // Verify withdrawal PIN if set
    const profile = db.prepare('SELECT withdrawal_pin, pin_attempts, pin_locked_until FROM seller_profiles WHERE user_id = ?').get(req.user.id);
    if (profile && profile.withdrawal_pin) {
      if (!withdrawal_pin) {
        return res.status(400).json({ error: 'Code secret requis pour effectuer un retrait.' });
      }

      // Anti-course : tentative comptée atomiquement AVANT la vérification bcrypt
      const MAX_ATTEMPTS = 3;
      const reserved = db.prepare(`
        UPDATE seller_profiles SET pin_attempts = COALESCE(pin_attempts, 0) + 1
        WHERE user_id = ? AND (pin_locked_until IS NULL OR pin_locked_until <= ?)
        RETURNING pin_attempts
      `).get(req.user.id, new Date().toISOString());
      const lockPin = () => {
        // Délai exponentiel : 1h après 3 échecs, 6h après rechute, 24h après
        const prevLock = profile.pin_locked_until ? new Date(profile.pin_locked_until) : null;
        const lockMinutes = prevLock && prevLock > new Date(Date.now() - 60 * 60 * 1000) ? 360 :
                            prevLock && prevLock > new Date(Date.now() - 6 * 60 * 60 * 1000) ? 1440 : 60;
        const lockedUntil = new Date(Date.now() + lockMinutes * 60 * 1000).toISOString();
        db.prepare('UPDATE seller_profiles SET pin_attempts = 0, pin_locked_until = ? WHERE user_id = ?').run(lockedUntil, req.user.id);
        return lockMinutes >= 1440 ? '24h' : lockMinutes >= 360 ? '6h' : '1h';
      };
      if (!reserved) {
        const remaining = profile.pin_locked_until ? Math.max(1, Math.ceil((new Date(profile.pin_locked_until) - new Date()) / 60000)) : 60;
        return res.status(429).json({ error: `Trop de tentatives incorrectes. Réessayez dans ${remaining} minute(s).` });
      }
      if (reserved.pin_attempts > MAX_ATTEMPTS) {
        return res.status(429).json({ error: `Trop de tentatives incorrectes. Compte bloqué ${lockPin()}.` });
      }

      const valid = await bcrypt.compare(String(withdrawal_pin), profile.withdrawal_pin);
      if (!valid) {
        if (reserved.pin_attempts >= MAX_ATTEMPTS) {
          return res.status(429).json({ error: `Trop de tentatives incorrectes. Compte bloqué ${lockPin()}.` });
        }
        return res.status(400).json({ error: `Code secret incorrect. ${MAX_ATTEMPTS - reserved.pin_attempts} tentative(s) restante(s).` });
      }

      // Reset attempts on success
      db.prepare('UPDATE seller_profiles SET pin_attempts = 0, pin_locked_until = NULL WHERE user_id = ?').run(req.user.id);
    }

    if (!amount || parseInt(amount) < 1000) {
      return res.status(400).json({ error: 'Le montant minimum de retrait est 1 000 FCFA.' });
    }
    if (!payment_method || !['wave', 'orange_money'].includes(payment_method)) {
      return res.status(400).json({ error: 'Méthode de paiement invalide.' });
    }
    if (!payment_number || typeof payment_number !== 'string' || !/^\+?[\d\s-]{8,20}$/.test(payment_number.trim())) {
      return res.status(400).json({ error: 'Numéro de paiement invalide.' });
    }

    // Verrouillage transactionnel pour éviter les double-retraits
    let withdrawalId;
    const createWithdrawal = db.transaction(() => {
      const grossAvailable = db.prepare(`
        SELECT COALESCE(SUM(net_amount), 0) as total
        FROM seller_earnings WHERE seller_id = ? AND status = 'available'
      `).get(req.user.id).total;

      const pendingWdAmount = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM withdrawal_requests WHERE seller_id = ? AND status IN ('pending', 'approved')
      `).get(req.user.id).total;

      const balance = Math.max(0, grossAvailable - pendingWdAmount);

      if (parseInt(amount) > balance) {
        throw Object.assign(new Error(`Solde insuffisant. Disponible: ${balance.toLocaleString('fr-FR')} FCFA`), { statusCode: 400 });
      }

      const pendingWithdrawal = db.prepare(`SELECT id FROM withdrawal_requests WHERE seller_id = ? AND status = 'pending'`).get(req.user.id);
      if (pendingWithdrawal) {
        throw Object.assign(new Error('Vous avez déjà une demande de retrait en cours.'), { statusCode: 400 });
      }

      const result = db.prepare(`
        INSERT INTO withdrawal_requests (seller_id, amount, payment_method, payment_number, status)
        VALUES (?, ?, ?, ?, 'pending')
      `).run(req.user.id, parseInt(amount), payment_method, payment_number.trim());
      return result.lastInsertRowid;
    });

    try {
      withdrawalId = createWithdrawal();
    } catch (txErr) {
      return res.status(txErr.statusCode || 400).json({ error: txErr.message });
    }

    // Notifier l'admin par email
    const sellerProfile = db.prepare('SELECT shop_name FROM seller_profiles WHERE user_id = ?').get(req.user.id);
    sendWithdrawalRequestEmail(req.user, sellerProfile?.shop_name || req.user.name, parseInt(amount), payment_method, payment_number.trim())
      .catch(err => console.error('[WITHDRAWAL EMAIL ERROR]', err.message));

    res.status(201).json({ message: "Demande de retrait soumise. L'admin va traiter votre demande sous 24h." });
  } catch (err) {
    console.error('Erreur withdraw:', err);
    res.status(500).json({ error: 'Erreur demande retrait.' });
  }
});

// GET /api/sellers/withdrawals - My withdrawal history
router.get('/withdrawals', authenticateToken, requireSeller, (req, res) => {
  try {
    const db = getDb();
    const withdrawals = db.prepare(`
      SELECT * FROM withdrawal_requests WHERE seller_id = ? ORDER BY created_at DESC
    `).all(req.user.id);
    res.json({ withdrawals });
  } catch (err) {
    res.status(500).json({ error: 'Erreur chargement retraits.' });
  }
});

module.exports = router;
