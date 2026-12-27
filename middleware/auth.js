const jwt = require('jsonwebtoken');
const { getDb } = require('../database/db');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set.');
  process.exit(1);
}

async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Accès refusé. Token manquant.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = getDb();
    const user = db.prepare('SELECT id, name, email, phone, role FROM users WHERE id = ?').get(decoded.userId);

    if (!user) {
      return res.status(401).json({ error: 'Utilisateur non trouvé.' });
    }

    try {
      const b = db.prepare('SELECT is_blocked FROM users WHERE id = ?').get(decoded.userId);
      if (b && b.is_blocked) return res.status(403).json({ error: 'Compte suspendu. Contactez le support.', account_blocked: true });
    } catch (_) { /* colonne pas encore migrée */ }

    // Reject token if user has logged out or changed password since it was issued
    if (decoded.tokenVersion !== undefined) {
      try {
        const row = db.prepare('SELECT token_version FROM users WHERE id = ?').get(decoded.userId);
        if (row && decoded.tokenVersion !== row.token_version) {
          return res.status(401).json({ error: 'Session expirée. Veuillez vous reconnecter.' });
        }
      } catch (_) { /* colonne pas encore migrée — on accepte */ }
    }

    req.user = user;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Session expirée. Veuillez vous reconnecter.' });
    }
    return res.status(403).json({ error: 'Token invalide.' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Accès réservé aux administrateurs.' });
  }
  next();
}

function requireSeller(req, res, next) {
  const db = require('../database/db').getDb();
  const profile = db.prepare("SELECT status FROM seller_profiles WHERE user_id = ?").get(req.user.id);
  if (!profile || profile.status !== 'approved') {
    return res.status(403).json({ error: 'Accès refusé. Compte vendeur non approuvé.' });
  }
  next();
}

function generateToken(userId, tokenVersion = 0) {
  return jwt.sign({ userId, tokenVersion }, JWT_SECRET, { expiresIn: '24h' });
}

function logAdminAction(req, action, target = null, details = null) {
  try {
    const db = getDb();
    // req.ip (trust proxy = 1) : IP ajoutée par le proxy Railway, non falsifiable par le client
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    db.prepare(`INSERT INTO admin_logs (admin_id, admin_email, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(req.user.id, req.user.email, action, target, details ? JSON.stringify(details) : null, ip);
  } catch (e) {
    console.error('[ADMIN LOG ERROR]', e.message);
  }
}

module.exports = { authenticateToken, requireAdmin, requireSeller, generateToken, logAdminAction };
