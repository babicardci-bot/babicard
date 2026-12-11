require('dotenv').config();

// Sentry — doit être initialisé le plus tôt possible, après dotenv
const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    sendDefaultPii: false,
    tracesSampleRate: 0.1,
  });
}

// Clé de chiffrement obligatoire — les codes de cartes doivent être chiffrés au repos
if (!process.env.CARD_ENCRYPTION_KEY || !/^[0-9a-f]{64}$/i.test(process.env.CARD_ENCRYPTION_KEY)) {
  console.error('[FATAL] CARD_ENCRYPTION_KEY manquante ou invalide (doit faire 64 caractères hexadécimaux). Arrêt du serveur.');
  process.exit(1);
}

// SITE_URL recommandée — sans elle les liens dans les emails pointent vers localhost
if (!process.env.SITE_URL) {
  console.warn('[WARNING] SITE_URL manquante. Les liens dans les emails de reset/vérification pointeront vers localhost.');
}

// Djamo : sans DJAMO_API_URL, les paiements partent vers l'environnement de TEST (staging)
if (process.env.NODE_ENV === 'production' && !process.env.DJAMO_API_URL) {
  console.error('[SECURITY WARNING] DJAMO_API_URL non définie — les paiements Djamo utilisent l\'API de staging !');
}

// Avertissement si l'OTP admin/vendeur est désactivé
if (process.env.DISABLE_ADMIN_OTP === 'true') {
  console.warn('[SECURITY WARNING] DISABLE_ADMIN_OTP=true — le second facteur OTP est désactivé pour les admins et vendeurs.');
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');

const app = express();

// Confiance au proxy Railway
app.set('trust proxy', 1);

// Sécurité — headers HTTP
// CSP — 2e ligne de défense contre le XSS : même si un script injecté s'exécute, il ne peut pas
// envoyer de données (token…) vers un domaine externe non autorisé (connect-src), ni charger
// de script tiers (script-src). 'unsafe-inline' reste nécessaire (scripts et onclick inline).
const GOOGLE_ADS = ['https://www.googletagmanager.com', 'https://*.googletagmanager.com', 'https://www.google.com',
  'https://www.googleadservices.com', 'https://googleads.g.doubleclick.net', 'https://*.doubleclick.net',
  'https://www.google-analytics.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com',
  'https://pagead2.googlesyndication.com'];
app.use(helmet.contentSecurityPolicy({
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'", 'https://www.gstatic.com', 'https://cdn.jsdelivr.net', ...GOOGLE_ADS],
    scriptSrcAttr: ["'unsafe-inline'"],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: ["'self'", 'https://*.googleapis.com', 'https://www.gstatic.com', 'https://cdn.jsdelivr.net', ...GOOGLE_ADS],
    frameSrc: ['https://*.doubleclick.net', 'https://www.googletagmanager.com', 'https://www.google.com'],
    workerSrc: ["'self'"],
    manifestSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"]
  }
}));

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  hsts: { maxAge: 31536000, includeSubDomains: true },
  frameguard: { action: 'deny' },
  xContentTypeOptions: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));

// Compression gzip — réduit la taille des réponses JSON et HTML
app.use(compression());

// CORS — accepter seulement les origines connues
const allowedOrigins = [
  'https://babicard.ci',
  'https://www.babicard.ci',
  'https://babicard-production.up.railway.app',
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:3000', 'http://localhost:8080'] : [])
];
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    // Rejet silencieux — pas de throw pour éviter le bruit Sentry sur les bots
    cb(null, false);
  },
  credentials: true
}));

// Rate limiting global — 500 requêtes par 15 minutes par IP
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  message: { error: 'Trop de requêtes, réessayez dans 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
}));

// Rate limiting sur login/register — 20 tentatives par 15 minutes
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Trop de tentatives de connexion, réessayez dans 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

// Rate limiting souple sur mot de passe oublié — 5 par heure
const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: 'Trop de demandes de réinitialisation, réessayez dans 1 heure.' },
  standardHeaders: true,
  legacyHeaders: false
});

// Rate limiting sur les paiements — 10 initiations par 15 minutes
const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Trop de tentatives de paiement, réessayez dans 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

// Rate limiting sur les retraits vendeur — 3 demandes par heure
const withdrawalLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: { error: 'Trop de demandes de retrait, réessayez dans 1 heure.' },
  standardHeaders: true,
  legacyHeaders: false
});

app.use(express.json({
  limit: '2mb',
  verify: (req, _res, buf) => {
    if (req.path.includes('/webhook')) req.rawBody = buf.toString('utf8');
  }
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Serve static files
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.apk')) {
      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', 'attachment; filename="Babicard.apk"');
    }
    // Ne pas mettre en cache les pages HTML (Cloudflare + navigateur)
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

// SEO files — sitemap dynamique incluant les produits actifs
app.get('/sitemap.xml', (req, res) => {
  try {
    const { getDb } = require('./database/db');
    const db = getDb();
    const baseUrl = process.env.SITE_URL || 'https://www.babicard.ci';
    const staticPages = ['', '/about', '/faq', '/cgu'];
    const products = db.prepare("SELECT id FROM products WHERE is_active = 1").all();

    const urls = [
      ...staticPages.map(p => `<url><loc>${baseUrl}${p}</loc><changefreq>weekly</changefreq><priority>${p === '' ? '1.0' : '0.7'}</priority></url>`),
      ...products.map(p => `<url><loc>${baseUrl}/?product=${p.id}</loc><changefreq>daily</changefreq><priority>0.8</priority></url>`)
    ].join('\n');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`;
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(xml);
  } catch(e) {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.sendFile(require('path').join(__dirname, 'public/sitemap.xml'));
  }
});
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.sendFile(require('path').join(__dirname, 'public/robots.txt'));
});

// Serve uploads from persistent volume (/data/uploads) if available, fallback to public/uploads
const persistentUploadsDir = process.env.DB_PATH
  ? require('path').join(require('path').dirname(process.env.DB_PATH), 'uploads')
  : null;

// Protéger les documents KYC vendeurs — accès admin uniquement
// L'admin charge les documents via fetch() + en-tête Authorization, puis les affiche en blob:.
app.use('/uploads/seller-docs', (req, res, next) => {
  const { authenticateToken } = require('./middleware/auth');
  // Le token doit venir de l'en-tête Authorization (jamais de l'URL : historique, logs)
  authenticateToken(req, res, () => {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Accès réservé aux administrateurs.' });
    }
    next();
  });
});

if (persistentUploadsDir) {
  require('fs').mkdirSync(persistentUploadsDir, { recursive: true });
  app.use('/uploads', require('express').static(persistentUploadsDir));
}

// Ensure upload directories exist
const uploadDirs = ['public/uploads', 'public/uploads/seller-docs'];
uploadDirs.forEach(dir => {
  const fullPath = path.join(__dirname, dir);
  if (!require('fs').existsSync(fullPath)) require('fs').mkdirSync(fullPath, { recursive: true });
});

// API Routes — login/register limité à 20/15min, forgot-password à 5/heure
const authRouter = require('./routes/auth');
app.use('/api/auth/forgot-password', forgotPasswordLimiter);
app.use('/api/auth/reset-password', forgotPasswordLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/verify-otp', authLimiter);
// Rate limit renvoi code vérification — 5 tentatives par heure
app.use('/api/auth/resend-verification', rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: 'Trop de demandes, réessayez dans 1 heure.' },
  standardHeaders: true,
  legacyHeaders: false
}));
app.use('/api/auth', authRouter);
app.use('/api/products', require('./routes/products'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/payment/djamo/initiate', paymentLimiter);
app.use('/api/payment/djamo/status', rateLimit({ windowMs: 60 * 1000, max: 30, message: { error: 'Trop de requêtes.' } }));
app.use('/api/payment', require('./routes/payment'));

// Rate limiting admin — 200 requêtes par 15 minutes
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: { error: 'Trop de requêtes admin, réessayez dans 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});
const { authenticateToken, requireAdmin } = require('./middleware/auth');
app.use('/api/admin', adminLimiter, authenticateToken, requireAdmin, require('./routes/admin'));
app.use('/api/sellers/withdraw', withdrawalLimiter);
// Upload de documents KYC — 10 par heure et par IP (évite de remplir le disque)
app.use('/api/sellers/upload-doc', rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: { error: 'Trop d\'envois de documents, réessayez dans 1 heure.' }, standardHeaders: true, legacyHeaders: false }));
app.use('/api/sellers', require('./routes/sellers'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/promos', require('./routes/promos'));

// Health check
app.get('/api/health', (req, res) => {
  try {
    // Public : pas de statistiques métier (nb clients, commandes, stock) — seulement l'état
    require('./database/db').getDb().prepare('SELECT 1').get();
    res.json({ status: 'OK', timestamp: new Date().toISOString(), db: 'connected' });
  } catch (err) {
    console.error('[HEALTH]', err.message);
    res.status(500).json({ status: 'ERROR', timestamp: new Date().toISOString() });
  }
});

// SPA fallback
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.post('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'register.html')));
app.post('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'register.html')));
app.post('/forgot-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgot-password.html')));
app.post('/reset-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reset-password.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/seller', (req, res) => res.sendFile(path.join(__dirname, 'public', 'seller-dashboard.html')));
app.get('/seller-register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'seller-register.html')));
app.get('/forgot-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgot-password.html')));
app.get('/reset-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reset-password.html')));
app.get('/2fa-setup', (_req, res) => res.sendFile(path.join(__dirname, 'public', '2fa-setup.html')));
app.get('/suivi/:orderId/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'suivi.html')));
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'public', 'about.html')));
app.get('/faq', (req, res) => res.sendFile(path.join(__dirname, 'public', 'faq.html')));
app.get('/cgu', (req, res) => res.sendFile(path.join(__dirname, 'public', 'cgu.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// 404 for unknown API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ error: 'Route API non trouvée' });
});

// Sentry error handler (doit être avant le handler global)
Sentry.setupExpressErrorHandler(app);

// Global error handler
app.use((err, req, res, next) => {
  console.error('Erreur serveur:', err.stack);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: status < 500 ? (err.message || 'Requête invalide') : 'Erreur interne du serveur',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

const PORT = process.env.PORT || 3000;

// Auto-cancel pending orders older than 30 minutes
function cancelExpiredOrders() {
  try {
    const { getDb } = require('./database/db');
    const db = getDb();
    const expiredOrders = db.prepare(`
      SELECT id FROM orders
      WHERE payment_status = 'pending'
      AND created_at <= datetime('now', '-30 minutes')
    `).all();

    if (expiredOrders.length === 0) return;

    const cancelOrder = db.transaction((orders) => {
      for (const order of orders) {
        db.prepare("UPDATE orders SET payment_status = 'failed' WHERE id = ?").run(order.id);
        db.prepare("UPDATE cards SET status = 'available', order_id = NULL WHERE order_id = ? AND status = 'reserved'").run(order.id);
        db.prepare("UPDATE order_items SET card_id = NULL WHERE order_id = ?").run(order.id);
        // Restaurer le quota promo si utilisé
        const promoUse = db.prepare('SELECT promo_code_id FROM promo_code_uses WHERE order_id = ?').get(order.id);
        if (promoUse) {
          db.prepare('DELETE FROM promo_code_uses WHERE order_id = ?').run(order.id);
          db.prepare('UPDATE promo_codes SET uses_count = MAX(0, uses_count - 1) WHERE id = ?').run(promoUse.promo_code_id);
        }
      }
    });

    cancelOrder(expiredOrders);
    console.log(`[AUTO-CANCEL] ${expiredOrders.length} commande(s) expirée(s) annulée(s).`);
  } catch (err) {
    console.error('[AUTO-CANCEL] Erreur:', err.message);
  }
}

// Libère les gains vendeur après la période de blocage (anti-fraude codes invalides)
function releaseSellerEarnings() {
  try {
    const { getDb } = require('./database/db');
    const db = getDb();
    const holdHours = Math.max(0, parseInt(process.env.SELLER_EARNINGS_HOLD_HOURS || '72', 10) || 0);
    const result = db.prepare(`
      UPDATE seller_earnings SET status = 'available'
      WHERE status = 'pending'
        AND created_at <= datetime('now', ?)
        AND order_id IN (SELECT id FROM orders WHERE payment_status = 'paid' AND delivery_status IN ('delivered', 'partial'))
        AND order_id NOT IN (SELECT order_id FROM refund_requests WHERE status = 'pending')
    `).run(`-${holdHours} hours`);
    if (result.changes > 0) console.log(`[EARNINGS] ${result.changes} gain(s) vendeur libéré(s) après ${holdHours}h.`);
  } catch (err) {
    console.error('[EARNINGS] Erreur libération gains:', err.message);
  }
}

// ===== CRON JOBS =====
const { sendAbandonedCartEmail, sendReviewRequestEmail, sendBackupEmail, sendBackupFailedEmail } = require('./services/email');
const fs = require('fs');

async function sendAbandonedCartReminders() {
  try {
    const { getDb } = require('./database/db');
    const db = getDb();
    const orders = db.prepare(`
      SELECT o.*, u.name, u.email FROM orders o
      JOIN users u ON o.user_id = u.id
      WHERE o.payment_status = 'pending'
        AND o.reminder_sent = 0
        AND o.created_at <= datetime('now', '-1 hour')
        AND o.created_at >= datetime('now', '-23 hours')
    `).all();
    for (const order of orders) {
      try {
        await sendAbandonedCartEmail({ name: order.name, email: order.email }, order);
        db.prepare('UPDATE orders SET reminder_sent = 1 WHERE id = ?').run(order.id);
        console.log(`[ABANDONED CART] Email envoyé — commande #${order.id}`);
      } catch (e) { console.error('[ABANDONED CART] Erreur email:', e.message); }
    }
  } catch (err) { console.error('[ABANDONED CART] Erreur:', err.message); }
}

async function sendReviewEmails() {
  try {
    const { getDb } = require('./database/db');
    const db = getDb();
    const orders = db.prepare(`
      SELECT o.*, u.name, u.email FROM orders o
      JOIN users u ON o.user_id = u.id
      WHERE o.payment_status = 'paid'
        AND o.delivery_status = 'delivered'
        AND o.review_sent = 0
        AND o.paid_at <= datetime('now', '-30 minutes')
      LIMIT 50
    `).all();
    for (const order of orders) {
      try {
        // Récupérer le premier produit de la commande pour le lien direct
        const firstItem = db.prepare(`
          SELECT oi.product_id, p.name as product_name
          FROM order_items oi JOIN products p ON oi.product_id = p.id
          WHERE oi.order_id = ? LIMIT 1
        `).get(order.id);
        await sendReviewRequestEmail({ name: order.name, email: order.email }, order, firstItem);
        db.prepare('UPDATE orders SET review_sent = 1 WHERE id = ?').run(order.id);
        console.log(`[REVIEW] Email envoyé — commande #${order.id}`);
      } catch (e) { console.error('[REVIEW] Erreur email:', e.message); }
    }
  } catch (err) { console.error('[REVIEW] Erreur:', err.message); }
}

async function backupDatabase() {
  try {
    const { getDb } = require('./database/db');
    const db = getDb();
    // Chemin réel de la base ouverte (évite tout décalage avec un nom par défaut codé en dur)
    const dbPath = db.name;
    const backupDir = path.join(path.dirname(dbPath), 'backups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    const backupPath = path.join(backupDir, `babicard-${date}.db`);
    // Sauvegarde à chaud SQLite : cohérente même en mode WAL (copyFileSync pouvait omettre les écritures récentes)
    await db.backup(backupPath);
    // Garder seulement les 7 derniers backups
    const files = fs.readdirSync(backupDir).filter(f => f.endsWith('.db')).sort();
    if (files.length > 7) {
      files.slice(0, files.length - 7).forEach(f => fs.unlinkSync(path.join(backupDir, f)));
    }
    const sizeMb = (fs.statSync(backupPath).size / 1024 / 1024).toFixed(2);
    console.log(`[BACKUP] Base de données sauvegardée → ${backupPath} (${sizeMb} Mo)`);
    try { await sendBackupEmail(backupPath, date, sizeMb); } catch (e) { console.error('[BACKUP] Email erreur:', e.message); }
  } catch (err) {
    console.error('[BACKUP] Erreur:', err.message);
    try { await sendBackupFailedEmail(err.message); } catch {}
  }
}

// Initialize Firebase
const { initFirebase } = require('./services/notifications');
initFirebase();

// Initialize DB then start server
const { initializeDatabase } = require('./database/db');
initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`\n========================================`);
      console.log(`  Babicard.ci — Serveur démarré`);
      console.log(`  URL:   http://localhost:${PORT}`);
      console.log(`  Admin: http://localhost:${PORT}/admin`);
      console.log(`  API:   http://localhost:${PORT}/api/health`);
      console.log(`========================================\n`);
    });

    // Run every 10 minutes
    setInterval(cancelExpiredOrders, 10 * 60 * 1000);
    cancelExpiredOrders();

    // Libération des gains vendeur — toutes les 30 minutes
    setInterval(releaseSellerEarnings, 30 * 60 * 1000);
    releaseSellerEarnings();

    // Abandoned cart reminder — every 30 minutes
    setInterval(sendAbandonedCartReminders, 30 * 60 * 1000);

    // Review request emails — every 30 minutes
    setInterval(sendReviewEmails, 30 * 60 * 1000);

    // Nightly backup — every 24 hours
    setInterval(backupDatabase, 24 * 60 * 60 * 1000);
    backupDatabase();
  })
  .catch(err => {
    console.error('Erreur initialisation base de données:', err);
    process.exit(1);
  });

module.exports = app;
