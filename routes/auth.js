const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../database/db');
const { authenticateToken, generateToken } = require('../middleware/auth');
const { sendPasswordResetEmail, sendWelcomeEmail, sendEmailVerificationEmail, sendLoginOTPEmail } = require('../services/email');

// Rate limiter strict sur la vérification OTP — 5 tentatives / 10 minutes par IP
const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  message: { error: 'Trop de tentatives. Réessayez dans 10 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true
});

// Noms : lettres (accents inclus), espaces, apostrophe, tiret, point — pas de < > { } " etc.
const NAME_REGEX = /^[\p{L}\p{M}][\p{L}\p{M} '’.\-]{1,59}$/u;
function isValidName(name) {
  return typeof name === 'string' && NAME_REGEX.test(name.trim());
}

// Domaines email bloqués (jetables / utilisés pour des attaques) — extensible via BLOCKED_EMAIL_DOMAINS=dom1.com,dom2.com
const { isDisposableEmail: isBlockedEmail } = require('../services/disposable-domains');

// POST /api/auth/register
router.post('/register', async (req, res) => {
  try {
    const { name, email, phone, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Nom, email et mot de passe sont obligatoires.' });
    }
    if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Données invalides.' });
    }
    if (!isValidName(name)) {
      return res.status(400).json({ error: 'Nom invalide. Utilisez uniquement des lettres, espaces, apostrophes ou tirets (2 à 60 caractères).' });
    }
    if (isBlockedEmail(email)) {
      console.warn('[REGISTER] Domaine email bloqué:', email.split('@').pop(), '| IP:', req.ip);
      return res.status(400).json({ error: 'Cette adresse email n\'est pas acceptée. Utilisez une adresse email personnelle.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' });
    }
    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
      return res.status(400).json({ error: 'Le mot de passe doit contenir au moins une majuscule, une minuscule et un chiffre.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Adresse email invalide.' });
    }

    const db = getDb();
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase().trim());
    if (existing) {
      return res.status(409).json({ error: 'Un compte existe déjà avec cet email.' });
    }

    const password_hash = await bcrypt.hash(password, 12);
    const result = db.prepare(
      `INSERT INTO users (name, email, phone, password_hash, role, email_verified) VALUES (?, ?, ?, ?, 'client', 0)`
    ).run(name.trim(), email.toLowerCase().trim(), phone || null, password_hash);

    const userId = result.lastInsertRowid;
    const user = db.prepare('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?').get(userId);

    // Generate email verification token (24h)
    const verifyToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO email_verification_tokens (user_id, token, expires_at) VALUES (?, ?, ?)').run(userId, verifyToken, expiresAt);

    const baseUrl = process.env.SITE_URL || process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
    const verifyLink = `${baseUrl}/api/auth/verify-email?token=${verifyToken}`;

    sendEmailVerificationEmail(user, verifyLink).then(r => {
      console.log(`[REGISTER] Email vérification → ${user.email}: ${JSON.stringify(r)}`);
    }).catch(err => {
      console.error(`[REGISTER] Erreur email vérification → ${user.email}:`, err.message);
    });

    res.status(201).json({
      message: 'Compte créé ! Vérifiez votre email pour activer votre compte.',
      email_verification_required: true
    });
  } catch (err) {
    console.error('Erreur register:', err);
    res.status(500).json({ error: 'Erreur lors de la création du compte.' });
  }
});

// GET /api/auth/verify-email?token=xxx
router.get('/verify-email', (req, res) => {
  try {
    const { token } = req.query;
    if (!token || typeof token !== 'string' || token.length > 100) {
      return res.redirect('/login?verify_error=1');
    }

    const db = getDb();
    const record = db.prepare('SELECT * FROM email_verification_tokens WHERE token = ? AND used = 0').get(token);

    if (!record) return res.redirect('/login?verify_error=1');
    if (new Date(record.expires_at) < new Date()) return res.redirect('/login?verify_expired=1');

    db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(record.user_id);
    db.prepare('UPDATE email_verification_tokens SET used = 1 WHERE id = ?').run(record.id);

    const newUser = db.prepare('SELECT id, name, email FROM users WHERE id = ? AND COALESCE(is_blocked, 0) = 0').get(record.user_id);
    if (newUser) sendWelcomeEmail(newUser).catch(() => {});

    res.redirect('/login?verified=1');
  } catch (err) {
    console.error('Erreur verify-email:', err);
    res.redirect('/login?verify_error=1');
  }
});

// POST /api/auth/resend-verification
router.post('/resend-verification', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email obligatoire.' });

    const db = getDb();
    const user = db.prepare('SELECT id, name, email, email_verified FROM users WHERE email = ? AND COALESCE(is_blocked, 0) = 0').get(email.toLowerCase().trim());

    // Always return success to avoid email enumeration
    if (!user || user.email_verified) {
      return res.json({ message: 'Si cet email existe et n\'est pas encore vérifié, un lien a été envoyé.' });
    }

    // Invalidate old tokens
    db.prepare('DELETE FROM email_verification_tokens WHERE user_id = ?').run(user.id);

    const verifyToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO email_verification_tokens (user_id, token, expires_at) VALUES (?, ?, ?)').run(user.id, verifyToken, expiresAt);

    const baseUrl = process.env.SITE_URL || process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
    const verifyLink = `${baseUrl}/api/auth/verify-email?token=${verifyToken}`;

    const emailResult = await sendEmailVerificationEmail(user, verifyLink);
    console.log(`[RESEND] Email vérification → ${user.email}: ${JSON.stringify(emailResult)}`);

    res.json({ message: 'Si cet email existe et n\'est pas encore vérifié, un lien a été envoyé.' });
  } catch (err) {
    console.error('Erreur resend-verification:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password, two_fa_code } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe sont obligatoires.' });
    }

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase().trim());
    if (!user) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    }
    if (user.is_blocked) {
      return res.status(403).json({ error: 'Compte suspendu. Contactez le support.', account_blocked: true });
    }

    // Limitation des essais PAR COMPTE + IP (et non par compte seul) : sinon n'importe qui
    // pourrait bloquer le compte du propriétaire en tapant 10 faux mots de passe.
    // La tentative est enregistrée AVANT bcrypt (atomique) → les requêtes parallèles sont comptées.
    const PER_IP_MAX = 10;          // essais / 30 min pour un même compte depuis une même IP
    const GLOBAL_MAX = 100;         // essais / 30 min sur un compte, toutes IP confondues (attaque distribuée)
    const otpProtected = ['admin', 'seller'].includes(user.role) && process.env.DISABLE_ADMIN_OTP !== 'true';
    const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const ip = req.ip || 'inconnue';
    db.prepare('DELETE FROM login_failures WHERE user_id = ? AND created_at <= ?').run(user.id, since);
    const attemptId = db.prepare('INSERT INTO login_failures (user_id, ip, created_at) VALUES (?, ?, ?)')
      .run(user.id, ip, new Date().toISOString()).lastInsertRowid;
    const ipCount = db.prepare('SELECT COUNT(*) c FROM login_failures WHERE user_id = ? AND ip = ? AND created_at > ?').get(user.id, ip, since).c;
    const allCount = db.prepare('SELECT COUNT(*) c FROM login_failures WHERE user_id = ? AND created_at > ?').get(user.id, since).c;
    if (ipCount > PER_IP_MAX || (!otpProtected && allCount > GLOBAL_MAX)) {
      if (user.role === 'admin' && ipCount === PER_IP_MAX + 1) {
        console.warn(`[SECURITE] Trop d'essais de connexion sur le compte admin #${user.id} depuis l'IP ${ip} — IP bloquée 30 min pour ce compte`);
      }
      return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans 30 minutes.' });
    }
    const loginFailed = () => {
      if (user.role === 'admin') console.warn(`[SECURITE] Échec de connexion admin #${user.id} depuis l'IP ${ip} (${ipCount}/${PER_IP_MAX})`);
    };

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      loginFailed();
      return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    }

    // Block unverified accounts — only allow login if explicitly verified (= 1)
    if (user.email_verified !== 1) {
      return res.status(403).json({
        error: 'Veuillez vérifier votre adresse email avant de vous connecter.',
        email_not_verified: true
      });
    }

    // 2FA TOTP (Google Authenticator) — obligatoire si activée sur le compte
    if (user.two_fa_enabled && user.two_fa_secret) {
      if (!two_fa_code) {
        // 401 (et non 200) : les clients qui ne gèrent pas la 2FA affichent simplement le message
        return res.status(401).json({
          error: 'Code de vérification en deux étapes requis (Google Authenticator).',
          two_fa_required: true
        });
      }
      const totpValid = speakeasy.totp.verify({
        secret: user.two_fa_secret,
        encoding: 'base32',
        token: String(two_fa_code).replace(/\s/g, ''),
        window: 1
      });
      if (!totpValid) {
        // Tentative déjà comptée ci-dessus (même limite que le mot de passe)
        loginFailed();
        return res.status(401).json({ error: 'Code 2FA incorrect.', two_fa_required: true });
      }
    }

    // Succès (mot de passe + 2FA validés) : on efface les essais de cette IP
    db.prepare('DELETE FROM login_failures WHERE user_id = ? AND (ip = ? OR id = ?)').run(user.id, ip, attemptId);
    db.prepare('UPDATE users SET login_attempts = 0, login_locked_until = NULL WHERE id = ?').run(user.id);

    // Email OTP obligatoire pour admin et vendeurs (désactivable via DISABLE_ADMIN_OTP=true)
    if (['admin', 'seller'].includes(user.role) && process.env.DISABLE_ADMIN_OTP !== 'true') {
      const db2 = getDb();
      db2.prepare('DELETE FROM email_otp_tokens WHERE user_id = ? AND used = 0').run(user.id);
      const otpCode = String(100000 + (parseInt(require('crypto').randomBytes(3).toString('hex'), 16) % 900000)).padStart(6, '0');
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      db2.prepare('INSERT INTO email_otp_tokens (user_id, code, expires_at) VALUES (?, ?, ?)').run(user.id, otpCode, expiresAt);
      sendLoginOTPEmail(user, otpCode).catch(err => {
        console.error('[OTP] Erreur envoi email OTP:', err.message);
      });
      return res.status(200).json({
        email_otp_required: true,
        message: `Code envoyé à ${user.email.replace(/(.{2}).+(@.+)/, '$1***$2')}. Valide 10 minutes.`
      });
    }

    const token = generateToken(user.id, user.token_version || 0);
    res.json({
      message: 'Connexion réussie!',
      token,
      user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role, created_at: user.created_at }
    });
  } catch (err) {
    console.error('Erreur login:', err);
    res.status(500).json({ error: 'Erreur lors de la connexion.' });
  }
});

// POST /api/auth/verify-otp — Vérifie le code OTP envoyé par email
router.post('/verify-otp', otpLimiter, async (req, res) => {
  try {
    const { email, otp_code } = req.body;
    if (!email || !otp_code) return res.status(400).json({ error: 'Email et code requis.' });

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase().trim());
    if (!user || user.is_blocked) return res.status(401).json({ error: 'Code invalide ou expiré.' });

    const record = db.prepare(
      'SELECT * FROM email_otp_tokens WHERE user_id = ? AND used = 0 ORDER BY created_at DESC LIMIT 1'
    ).get(user.id);

    if (!record) return res.status(401).json({ error: 'Code invalide ou expiré. Reconnectez-vous.' });

    // Max 5 tentatives
    if (record.attempts >= 5) {
      db.prepare('UPDATE email_otp_tokens SET used = 1 WHERE id = ?').run(record.id);
      return res.status(429).json({ error: 'Trop de tentatives. Veuillez vous reconnecter.' });
    }

    if (new Date(record.expires_at) < new Date()) {
      db.prepare('UPDATE email_otp_tokens SET used = 1 WHERE id = ?').run(record.id);
      return res.status(401).json({ error: 'Code expiré. Veuillez vous reconnecter.' });
    }

    if (record.code !== String(otp_code).trim()) {
      db.prepare('UPDATE email_otp_tokens SET attempts = attempts + 1 WHERE id = ?').run(record.id);
      const remaining = 4 - record.attempts;
      return res.status(401).json({ error: `Code incorrect. ${remaining} tentative(s) restante(s).` });
    }

    // Code valide — invalider et émettre JWT
    db.prepare('UPDATE email_otp_tokens SET used = 1 WHERE id = ?').run(record.id);
    const token = generateToken(user.id, user.token_version || 0);
    res.json({
      message: 'Connexion réussie!',
      token,
      user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role, created_at: user.created_at }
    });
  } catch (err) {
    console.error('Erreur verify-otp:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/auth/logout — invalide le token côté serveur
router.post('/logout', authenticateToken, (req, res) => {
  try {
    const db = getDb();
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(req.user.id);
    res.json({ message: 'Déconnexion réussie.' });
  } catch (err) {
    console.error('Erreur logout:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateToken, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id, name, email, phone, role, email_verified, avatar, two_fa_enabled, created_at FROM users WHERE id = ?').get(req.user.id);
  res.json({ user });
});

// POST /api/auth/avatar — mettre à jour l'avatar (base64)
router.post('/avatar', authenticateToken, (req, res) => {
  try {
    const { avatar } = req.body;
    if (!avatar) return res.status(400).json({ error: 'Avatar requis.' });
    if (typeof avatar !== 'string' || !/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)) {
      return res.status(400).json({ error: 'Format d\'image invalide (PNG, JPEG ou WEBP).' });
    }
    // Limit size ~500KB base64
    if (avatar.length > 700000) return res.status(400).json({ error: 'Image trop grande. Maximum 500KB.' });
    const db = getDb();
    db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatar, req.user.id);
    res.json({ message: 'Avatar mis à jour.', avatar });
  } catch (err) {
    console.error('Erreur avatar:', err);
    res.status(500).json({ error: 'Erreur lors de la mise à jour de l\'avatar.' });
  }
});

// PUT /api/auth/me — mettre à jour nom et téléphone
router.put('/me', authenticateToken, (req, res) => {
  try {
    const { name, phone } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Le nom est obligatoire.' });
    }
    if (name.trim().length < 2) {
      return res.status(400).json({ error: 'Le nom doit contenir au moins 2 caractères.' });
    }
    if (!isValidName(name)) {
      return res.status(400).json({ error: 'Nom invalide. Utilisez uniquement des lettres, espaces, apostrophes ou tirets (2 à 60 caractères).' });
    }

    const phoneVal = phone?.trim() || null;
    if (phoneVal) {
      const cleaned = phoneVal.replace(/[\s\-\(\)\.]/g, '');
      const normalized = cleaned.startsWith('00225') ? '+' + cleaned.slice(2)
        : cleaned.startsWith('+225') ? cleaned
        : cleaned.startsWith('225') ? '+' + cleaned
        : '+225' + cleaned;
      if (!/^\+225\d{10}$/.test(normalized)) {
        return res.status(400).json({ error: 'Numéro de téléphone invalide. Format attendu : +225 suivi de 10 chiffres.' });
      }
    }

    const db = getDb();
    db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name.trim(), phoneVal, req.user.id);

    const updated = db.prepare('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?').get(req.user.id);
    res.json({ message: 'Profil mis à jour avec succès.', user: updated });
  } catch (err) {
    console.error('Erreur update profile:', err);
    res.status(500).json({ error: 'Erreur lors de la mise à jour du profil.' });
  }
});

// DELETE /api/auth/me — supprimer son compte (RGPD)
router.delete('/me', authenticateToken, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'Mot de passe requis pour confirmer la suppression.' });

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(404).json({ error: 'Compte introuvable.' });

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) return res.status(401).json({ error: 'Mot de passe incorrect.' });

    if (user.role === 'admin') return res.status(403).json({ error: 'Un compte administrateur ne peut pas être supprimé.' });

    // Check no pending orders
    const pendingOrder = db.prepare("SELECT id FROM orders WHERE user_id = ? AND payment_status = 'pending'").get(req.user.id);
    if (pendingOrder) return res.status(400).json({ error: 'Annulez vos commandes en attente avant de supprimer votre compte.' });

    const deleteAccount = db.transaction(() => {
      const id = req.user.id;
      // Release any reserved cards
      db.prepare("UPDATE cards SET status = 'available', order_id = NULL WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?) AND status = 'reserved'").run(id);
      // Tokens
      try { db.prepare('DELETE FROM promo_code_uses WHERE user_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM refund_requests WHERE user_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM email_otp_tokens WHERE user_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM email_verification_tokens WHERE user_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM fcm_tokens WHERE user_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(id); } catch(e) {}
      // Anonymize orders (keep for accounting, remove personal data)
      db.prepare("UPDATE orders SET delivery_email = '', delivery_phone = '' WHERE user_id = ?").run(id);
      // Seller profile
      try { db.prepare('DELETE FROM withdrawal_requests WHERE seller_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM seller_earnings WHERE seller_id = ?').run(id); } catch(e) {}
      try { db.prepare('DELETE FROM seller_profiles WHERE user_id = ?').run(id); } catch(e) {}
      try { db.prepare('UPDATE cards SET seller_id = NULL WHERE seller_id = ?').run(id); } catch(e) {}
      // Delete the user account
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    });

    deleteAccount();
    res.json({ message: 'Compte supprimé avec succès. Vos données personnelles ont été effacées.' });
  } catch (err) {
    console.error('Erreur delete account:', err);
    res.status(500).json({ error: 'Erreur lors de la suppression du compte.' });
  }
});

// POST /api/auth/change-password
router.post('/change-password', authenticateToken, async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ error: 'Mot de passe actuel et nouveau mot de passe sont obligatoires.' });
    }
    if (typeof new_password !== 'string' || new_password.length < 8) {
      return res.status(400).json({ error: 'Le nouveau mot de passe doit contenir au moins 8 caractères.' });
    }
    if (!/[A-Z]/.test(new_password) || !/[a-z]/.test(new_password) || !/[0-9]/.test(new_password)) {
      return res.status(400).json({ error: 'Le mot de passe doit contenir au moins une majuscule, une minuscule et un chiffre.' });
    }

    const db = getDb();
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    const isValid = await bcrypt.compare(current_password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
    }

    const new_hash = await bcrypt.hash(new_password, 12);
    db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(new_hash, req.user.id);
    res.json({ message: 'Mot de passe modifié avec succès.' });
  } catch (err) {
    console.error('Erreur change-password:', err);
    res.status(500).json({ error: 'Erreur lors du changement de mot de passe.' });
  }
});

// POST /api/auth/forgot-password
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email obligatoire.' });

    const db = getDb();
    const user = db.prepare('SELECT id, name, email FROM users WHERE email = ? AND COALESCE(is_blocked, 0) = 0').get(email.toLowerCase().trim());

    // Always return success to avoid email enumeration
    if (!user) return res.json({ message: 'Si cet email existe, un lien de réinitialisation a été envoyé.' });

    // Generate token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hour

    // Invalidate old tokens for this user
    db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(user.id);

    // Save new token
    db.prepare('INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES (?, ?, ?)').run(user.id, token, expiresAt);

    const baseUrl = process.env.SITE_URL || process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
    const resetLink = `${baseUrl}/reset-password?token=${token}`;

    await sendPasswordResetEmail(user, resetLink);

    res.json({ message: 'Si cet email existe, un lien de réinitialisation a été envoyé.' });
  } catch (err) {
    console.error('Erreur forgot-password:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/auth/reset-password
router.post('/reset-password', async (req, res) => {
  try {
    const { token, new_password } = req.body;
    if (!token || !new_password) return res.status(400).json({ error: 'Token et nouveau mot de passe obligatoires.' });
    if (new_password.length < 8) return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' });
    if (!/[A-Z]/.test(new_password)) return res.status(400).json({ error: 'Le mot de passe doit contenir au moins une majuscule.' });
    if (!/[a-z]/.test(new_password)) return res.status(400).json({ error: 'Le mot de passe doit contenir au moins une minuscule.' });
    if (!/[0-9]/.test(new_password)) return res.status(400).json({ error: 'Le mot de passe doit contenir au moins un chiffre.' });

    const db = getDb();
    const record = db.prepare('SELECT * FROM password_reset_tokens WHERE token = ? AND used = 0').get(token);

    if (!record) return res.status(400).json({ error: 'Lien invalide ou déjà utilisé.' });
    if (new Date(record.expires_at) < new Date()) return res.status(400).json({ error: 'Ce lien a expiré. Veuillez faire une nouvelle demande.' });

    const new_hash = await bcrypt.hash(new_password, 12);
    db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(new_hash, record.user_id);
    db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE id = ?').run(record.id);

    res.json({ message: 'Mot de passe réinitialisé avec succès. Vous pouvez maintenant vous connecter.' });
  } catch (err) {
    console.error('Erreur reset-password:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/auth/2fa/setup — Generate 2FA secret and QR code
router.post('/2fa/setup', authenticateToken, async (req, res) => {
  try {
    const db = getDb();
    const user = db.prepare('SELECT id, email, two_fa_enabled FROM users WHERE id = ?').get(req.user.id);
    if (user.two_fa_enabled) return res.status(400).json({ error: '2FA déjà activé.' });

    const secret = speakeasy.generateSecret({
      name: `Babicard.ci (${user.email})`,
      issuer: 'Babicard.ci',
      length: 20
    });

    // Store secret temporarily (not yet enabled until verified)
    db.prepare('UPDATE users SET two_fa_secret = ? WHERE id = ?').run(secret.base32, req.user.id);

    const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url);
    res.json({ qr_code: qrCodeUrl, secret: secret.base32, manual_key: secret.base32, message: 'Scannez le QR code avec Google Authenticator puis confirmez avec un code.' });
  } catch (err) {
    console.error('Erreur 2FA setup:', err);
    res.status(500).json({ error: 'Erreur configuration 2FA.' });
  }
});

// POST /api/auth/2fa/enable — Verify code and enable 2FA
router.post('/2fa/enable', authenticateToken, (req, res) => {
  try {
    const { code, token } = req.body;
    const otpCode = code || token;
    if (!otpCode) return res.status(400).json({ error: 'Code requis.' });

    const db = getDb();
    const user = db.prepare('SELECT id, two_fa_secret, two_fa_enabled, token_version, role FROM users WHERE id = ?').get(req.user.id);
    if (!user.two_fa_secret) return res.status(400).json({ error: 'Lancez d\'abord la configuration 2FA.' });
    if (user.two_fa_enabled) return res.status(400).json({ error: '2FA déjà activé.' });

    const valid = speakeasy.totp.verify({
      secret: user.two_fa_secret,
      encoding: 'base32',
      token: String(otpCode),
      window: 1
    });

    if (!valid) return res.status(400).json({ error: 'Code invalide. Réessayez.' });

    db.prepare('UPDATE users SET two_fa_enabled = 1 WHERE id = ?').run(req.user.id);

    // Issue a fresh token now that 2FA is fully configured
    const freshToken = generateToken(user.id, user.token_version || 0);
    res.json({ message: '2FA activé avec succès. Votre compte est maintenant sécurisé.', token: freshToken });
  } catch (err) {
    console.error('Erreur 2FA enable:', err);
    res.status(500).json({ error: 'Erreur activation 2FA.' });
  }
});

// POST /api/auth/2fa/disable — Disable 2FA (requires password + 2FA code)
router.post('/2fa/disable', authenticateToken, async (req, res) => {
  try {
    const { password, code } = req.body;
    if (!password || !code) return res.status(400).json({ error: 'Mot de passe et code 2FA requis.' });

    const db = getDb();
    const user = db.prepare('SELECT password_hash, two_fa_secret, two_fa_enabled FROM users WHERE id = ?').get(req.user.id);
    if (!user.two_fa_enabled) return res.status(400).json({ error: '2FA non activé.' });

    const validPwd = await bcrypt.compare(password, user.password_hash);
    if (!validPwd) return res.status(401).json({ error: 'Mot de passe incorrect.' });

    const validCode = speakeasy.totp.verify({
      secret: user.two_fa_secret,
      encoding: 'base32',
      token: String(code),
      window: 1
    });
    if (!validCode) return res.status(400).json({ error: 'Code 2FA invalide.' });

    db.prepare('UPDATE users SET two_fa_enabled = 0, two_fa_secret = NULL WHERE id = ?').run(req.user.id);
    res.json({ message: '2FA désactivé.' });
  } catch (err) {
    console.error('Erreur 2FA disable:', err);
    res.status(500).json({ error: 'Erreur désactivation 2FA.' });
  }
});

// GET /api/auth/unsubscribe — Unsubscribe from marketing emails (no auth required)
router.get('/unsubscribe', (req, res) => {
  try {
    const { token, uid } = req.query;
    if (!token || !uid) return res.status(400).send('Lien invalide.');

    const db = getDb();
    const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(parseInt(uid));
    if (!user) return res.status(404).send('Compte introuvable.');

    const expected = crypto.createHmac('sha256', process.env.JWT_SECRET || 'secret')
      .update(`unsub:${user.id}:${user.email}`)
      .digest('hex');

    if (typeof token !== 'string' || token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return res.status(400).send('Lien invalide ou expiré.');

    db.prepare('UPDATE users SET marketing_emails = 0 WHERE id = ?').run(user.id);
    res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Désinscription</title></head>
<body style="font-family:sans-serif;text-align:center;padding:60px;background:#f0f0f7;">
<h2 style="color:#6C63FF;">✓ Désinscription confirmée</h2>
<p>Vous ne recevrez plus d'emails marketing de Babicard.ci.</p>
<p><a href="${process.env.SITE_URL || 'https://babicard.ci'}" style="color:#6C63FF;">Retour au site</a></p>
</body></html>`);
  } catch (err) {
    console.error('Erreur unsubscribe:', err);
    res.status(500).send('Erreur serveur.');
  }
});

module.exports = router;
