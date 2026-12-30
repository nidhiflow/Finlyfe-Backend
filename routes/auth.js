import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { OAuth2Client } from 'google-auth-library';
import rateLimit from 'express-rate-limit';
import { pool, query } from '../db/index.js';
import { seedDefaultsForUser } from '../db/seed.js';
import { shownTier, publicUser } from '../services/tier.js';
import { sendOTP, sendWelcomeEmail, sendLoginAlert } from '../services/email.js';
import { deleteImage } from '../services/cloudinary.js';

const router = express.Router();

// Credential-guessing surfaces (login, OTP checks, password reset) get a tight
// per-IP cap; account creation gets a looser one so a shared NAT/office IP
// doesn't lock out real signups.
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again later.' },
});
const otpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again later.' },
});

const JWT_SECRET_FALLBACK_ALLOWED = process.env.NODE_ENV !== 'production';
if (!process.env.JWT_SECRET && !JWT_SECRET_FALLBACK_ALLOWED) {
    throw new Error('JWT_SECRET environment variable must be set in production');
}
const JWT_SECRET = process.env.JWT_SECRET || 'fallback-secret-development';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// Dev-only bypasses (demo login, admin login, testuser OTP skip) — disabled in
// production unless explicitly re-enabled via ALLOW_DEV_BYPASS.
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
const DEV_BYPASS_ENABLED = !IS_PRODUCTION && process.env.ALLOW_DEV_BYPASS === 'true';

// Temporary kill-switch for email OTP (set DISABLE_OTP=true). Used for the Razorpay
// verification walkthrough so reviewers can sign up / sign in / reset a password without
// waiting on an inbox. Every OTP code path below is left intact — unset the variable
// (or set it to anything other than 'true') and email verification is fully restored.
const OTP_DISABLED = !IS_PRODUCTION && process.env.DISABLE_OTP === 'true';
if (OTP_DISABLED) {
    console.warn('⚠️  DISABLE_OTP=true — email OTP verification is BYPASSED. Do not leave this on in production.');
}

import {authenticateToken} from '../middleware/auth.js';
async function recordLogin(id,method){
  try{await query(`WITH logged AS (UPDATE users SET last_login_at=NOW(),last_active_at=NOW(),last_login_method=$2 WHERE id=$1 RETURNING id)
    INSERT INTO login_events(id,user_id,method) SELECT $3,id,$2 FROM logged`,[id,method,uuidv4()]);}catch(e){console.warn('Login audit unavailable',e.message);}
}
// Generate 6-digit OTP
function generateOTP() {
    return crypto.randomInt(100000, 1000000).toString();
}

// Hash device info for fingerprinting
function hashDevice(userAgent) {
    return crypto.createHash('sha256').update(userAgent || 'unknown').digest('hex').slice(0, 16);
}

// POST /api/auth/signup — Step 1: Send OTP
router.post('/signup', authLimiter, async (req, res) => {
    try {
        const { name, password, phone } = req.body;
        const email = req.body.email?.toLowerCase();

        if (!name || !email || !password) {
            return res.status(400).json({ error: 'Name, email, and password are required' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Check if email already registered
        const { rows: existing } = await query('SELECT id FROM users WHERE email = $1', [email]);
        if (existing.length > 0) {
            return res.status(409).json({ error: 'This email is already registered. Please sign in instead.' });
        }

        const hashedPassword = bcrypt.hashSync(password, 10);

        // OTP bypass: create the account straight away and hand back a session.
        if (OTP_DISABLED) {
            const userId = uuidv4();
            await query(
                'INSERT INTO users (id, name, email, password, phone, email_verified) VALUES ($1, $2, $3, $4, $5, $6)',
                [userId, name, email, hashedPassword, phone || null, true]
            );

            await seedDefaultsForUser(userId);

            await recordLogin(userId,'email_signup');
        const token = jwt.sign({ id: userId, email, ver:0 }, JWT_SECRET, { expiresIn: '7d' });

            // Best-effort only — a missing/expired Brevo key must not fail the signup.
            setTimeout(() => sendWelcomeEmail(email, name).catch(() => {}), 2000);

            return res.status(201).json({
                token,
                otpDisabled: true,
                user: { id: userId, name, email, phone: phone || null, subscription_tier: shownTier('Free') },
            });
        }

        // Delete any old OTPs for this email
        await query("DELETE FROM otp_codes WHERE email = $1 AND type = 'signup'", [email]);

        // Generate and store OTP
        const code = generateOTP();
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

        await query(
            'INSERT INTO otp_codes (id, email, code, type, name, password, phone, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [uuidv4(), email, code, 'signup', name, hashedPassword, phone || null, expiresAt]
        );

        // Send OTP email
        await sendOTP(email, code, 'signup');

        res.json({ message: 'Verification code sent to your email', email });
    } catch (err) {
        console.error('Signup error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/verify-otp — Step 2: Verify and create account
router.post('/verify-otp', otpLimiter, async (req, res) => {
    try {
        const { code, type } = req.body;
        if (type != null && !['signup','reset'].includes(type)) return res.status(400).json({error:'Invalid verification purpose'});
        const email = req.body.email?.toLowerCase();

        if (!email || !code) {
            return res.status(400).json({ error: 'Email and verification code are required' });
        }

        // OTP bypass: nothing was ever emailed, so there is nothing to check. The reset flow
        // still calls this step, so wave it through; /reset-password re-checks the account.
        if (OTP_DISABLED) {
            return res.json({ message: 'Verification is currently disabled', verified: true, otpDisabled: true });
        }

        const { rows } = await query(
            'SELECT * FROM otp_codes WHERE email = $1 AND code = $2 AND type = $3 AND used = false ORDER BY created_at DESC LIMIT 1',
            [email, code, type || 'signup']
        );

        if (rows.length === 0) {
            return res.status(400).json({ error: 'Invalid verification code' });
        }

        const otp = rows[0];

        if (new Date() > new Date(otp.expires_at)) {
            return res.status(400).json({ error: 'Verification code has expired. Please request a new one.' });
        }

        if (type === 'reset') {
            // Don't mark as used yet — let /reset-password consume it
            return res.json({ message: 'Code verified', verified: true });
        }

        // Mark OTP as used (for signup flow)
        await query('UPDATE otp_codes SET used = true WHERE id = $1', [otp.id]);

        // Create user account
        const userId = uuidv4();
        await query(
            'INSERT INTO users (id, name, email, password, phone) VALUES ($1, $2, $3, $4, $5)',
            [userId, otp.name, email, otp.password, otp.phone || null]
        );

        // Seed default data
        await seedDefaultsForUser(userId);

        // Generate JWT
        await recordLogin(userId,'email_signup');
        const token = jwt.sign({ id: userId, email, ver:0 }, JWT_SECRET, { expiresIn: '7d' });

        // Send welcome email (small delay to avoid Brevo rate limit)
        setTimeout(() => sendWelcomeEmail(email, otp.name).catch(() => {}), 2000);

        // Clean up old OTPs
        await query("DELETE FROM otp_codes WHERE email = $1 AND type = 'signup'", [email]);

        res.status(201).json({
            token,
            user: { id: userId, name: otp.name, email, phone: otp.phone || null, subscription_tier: shownTier('Free') },
        });
    } catch (err) {
        console.error('Verify OTP error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/resend-otp
router.post('/resend-otp', otpLimiter, async (req, res) => {
    try {
        const { type } = req.body;
        if (type != null && !['signup','login','reset'].includes(type)) return res.status(400).json({error:'Invalid verification purpose'});
        const email = req.body.email?.toLowerCase();

        if (!email) {
            return res.status(400).json({ error: 'Email is required' });
        }

        if (OTP_DISABLED) {
            return res.json({ message: 'Verification is currently disabled', otpDisabled: true });
        }

        // Get existing OTP data (for signup, we need the name and password)
        const { rows } = await query(
            'SELECT * FROM otp_codes WHERE email = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1',
            [email, type || 'signup']
        );

        if (rows.length === 0) {
            return res.status(400).json({ error: 'No pending verification found. Please start over.' });
        }

        const oldOtp = rows[0];

        // Delete old OTPs
        await query('DELETE FROM otp_codes WHERE email = $1 AND type = $2', [email, type || 'signup']);

        // Generate new OTP
        const code = generateOTP();
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

        await query(
            'INSERT INTO otp_codes (id, email, code, type, name, password, phone, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [uuidv4(), email, code, type || 'signup', oldOtp.name, oldOtp.password, oldOtp.phone || null, expiresAt]
        );

        await sendOTP(email, code, type || 'signup');

        res.json({ message: 'New verification code sent to your email' });
    } catch (err) {
        console.error('Resend-OTP error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/google — Sign in or sign up with a Google ID token
router.post('/google', authLimiter, async (req, res) => {
    try {
        const { credential } = req.body;

        if (!credential) {
            return res.status(400).json({ error: 'Google credential is required' });
        }

        if (!googleClient) {
            return res.status(500).json({ error: 'Google sign-in is not configured on the server' });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: GOOGLE_CLIENT_ID,
        });
        const payload = ticket.getPayload();
        const email = payload?.email?.toLowerCase();

        if (!email || !payload.email_verified) {
            return res.status(401).json({ error: 'Google account email is not verified' });
        }

        const { rows } = await query('SELECT * FROM users WHERE email = $1 OR google_id = $2', [email, payload.sub]);
        let user;

        if (rows.length === 0) {
            // New user — create the account (no password; email already verified by Google)
            const userId = uuidv4();
            const { rows: created } = await query(
                'INSERT INTO users (id, name, email, google_id, photo, email_verified) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
                [userId, payload.name || email.split('@')[0], email, payload.sub, payload.picture || null, true]
            );
            user = created[0];
            await seedDefaultsForUser(userId);
            setTimeout(() => sendWelcomeEmail(email, user.name), 2000);
        } else {
            user = rows[0];
            if(rows.length!==1 || (user.google_id && user.google_id!==payload.sub) || (!user.google_id && !user.email_verified))return res.status(409).json({error:'Sign in using your existing verified account first.'});
            // Link Google to an existing email/password account on first Google sign-in
            if (!user.google_id) {
                const { rows: updated } = await query(
                    'UPDATE users SET google_id = $1, email_verified = true, photo = COALESCE(photo, $2) WHERE id = $3 RETURNING *',
                    [payload.sub, payload.picture || null, user.id]
                );
                user = updated[0];
            }
        }

        // Device tracking (no OTP challenge — Google has already verified the user)
        const userAgent = req.headers['user-agent'] || 'Unknown';
        const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'Unknown';
        const deviceHash = hashDevice(userAgent);

        const { rows: devices } = await query(
            'SELECT id FROM login_devices WHERE user_id = $1 AND device_hash = $2',
            [user.id, deviceHash]
        );
        if (devices.length === 0) {
            await query(
                'INSERT INTO login_devices (id, user_id, device_hash, device_info, ip_address) VALUES ($1, $2, $3, $4, $5)',
                [uuidv4(), user.id, deviceHash, userAgent, ip]
            );
        } else {
            await query(
                'UPDATE login_devices SET last_seen = NOW(), ip_address = $1 WHERE user_id = $2 AND device_hash = $3',
                [ip, user.id, deviceHash]
            );
        }

        await recordLogin(user.id,'google');
        const token = jwt.sign({ id: user.id, ver:user.auth_version||0 }, JWT_SECRET, { expiresIn: '7d' });

        res.json({
            token,
            user: publicUser(user),
        });
    } catch (err) {
        console.error('Google sign-in error:', err);
        res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
    }
});

// POST /api/auth/login
router.post('/login', otpLimiter, async (req, res) => {
    try {
        const { password } = req.body;
        const email = req.body.email?.toLowerCase();

        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password are required' });
        }

        // ── Demo account bypass ──────────────────────────────────────────────
        // The login screen shows demo@finly.app / demo123 — make it always work.
        if (DEV_BYPASS_ENABLED && email === 'demo@finly.app' && password === 'demo123') {
            let { rows: demoRows } = await query('SELECT * FROM users WHERE email = $1', [email]);
            if (demoRows.length === 0) {
                // Auto-create the demo user on first use, pre-loaded on Premium for beta testing
                const demoId = uuidv4();
                const demoHash = bcrypt.hashSync('demo123', 10);
                await query(
                    'INSERT INTO users (id, name, email, password, email_verified, subscription_tier) VALUES ($1, $2, $3, $4, $5, $6)',
                    [demoId, 'Demo User', email, demoHash, true, 'Premium']
                );
                await seedDefaultsForUser(demoId);
                demoRows = [{ id: demoId, name: 'Demo User', email, subscription_tier: 'Premium' }];
            } else if (demoRows[0].subscription_tier !== 'Premium') {
                // Keep the demo account on Premium even if it was created before this change
                await query('UPDATE users SET subscription_tier = $1 WHERE id = $2', ['Premium', demoRows[0].id]);
                demoRows[0].subscription_tier = 'Premium';
            }
            const demo = demoRows[0];
            const token = jwt.sign({ id: demo.id, ver:demo.auth_version||0 }, JWT_SECRET, { expiresIn: '7d' });
            return res.json({ token, user: { id: demo.id, name: demo.name, email: demo.email, subscription_tier: demo.subscription_tier || 'Premium' } });
        }
        // ────────────────────────────────────────────────────────────────────

        const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
        if (rows.length === 0) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const user = rows[0];

        // Handle case where user logged in via OAuth previously
        if (!user.password) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const validPassword = bcrypt.compareSync(password, user.password);
        if (!validPassword) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        // Device tracking & alerts
        const userAgent = req.headers['user-agent'] || 'Unknown';
        const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'Unknown';
        const deviceHash = hashDevice(userAgent);

        const { rows: devices } = await query(
            'SELECT * FROM login_devices WHERE user_id = $1 AND device_hash = $2',
            [user.id, deviceHash]
        );

        const isNewDevice = devices.length === 0;
        const lastSeen = devices[0]?.last_seen ? new Date(devices[0].last_seen) : null;
        const hoursSinceLastLogin = lastSeen ? (Date.now() - lastSeen.getTime()) / (1000 * 60 * 60) : Infinity;

        // Require OTP for EVERY login for extra security, just like the mock originally indicated.
        // Or if inactive for >48 hours (or new device). Letting it require OTP every time for parity.
        // Modify back to old backend semantics: only require OTP if inactive > 48h or new device
        if (!OTP_DISABLED && (hoursSinceLastLogin >= 24 || isNewDevice) && !(DEV_BYPASS_ENABLED && email === 'testuser@finly.com')) {
            // Delete old login OTPs
            await query("DELETE FROM otp_codes WHERE email = $1 AND type = 'login'", [email]);

            const code = generateOTP();
            const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
            await query(
                'INSERT INTO otp_codes (id, email, code, type, expires_at) VALUES ($1, $2, $3, $4, $5)',
                [uuidv4(), email, code, 'login', expiresAt]
            );
            await sendOTP(email, code, 'login');

            return res.json({
                requireOTP: true,
                email,
                message: 'For your security, please verify with the code sent to your email.'
            });
        }

        await recordLogin(user.id,'email_password');
        const token = jwt.sign({ id: user.id, ver:user.auth_version||0 }, JWT_SECRET, { expiresIn: '7d' });

        // Record the device. Previously this only ever UPDATEd — fine when a first-time device
        // was guaranteed to go through verify-login-otp (which INSERTs), but with OTP bypassed
        // that branch never runs, so a new device would never be stored at all.
        if (isNewDevice) {
            await query(
                'INSERT INTO login_devices (id, user_id, device_hash, device_info, ip_address) VALUES ($1, $2, $3, $4, $5)',
                [uuidv4(), user.id, deviceHash, userAgent, ip]
            );
        } else {
            await query(
                'UPDATE login_devices SET last_seen = NOW(), ip_address = $1 WHERE user_id = $2 AND device_hash = $3',
                [ip, user.id, deviceHash]
            );
        }

        res.json({
            token,
            user: publicUser(user),
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/verify-login-otp — Complete login after OTP
router.post('/verify-login-otp', otpLimiter, async (req, res) => {
    try {
        const { code } = req.body;
        const email = req.body.email?.toLowerCase();
        if (!email || !code) {
            return res.status(400).json({ error: 'Email and verification code are required' });
        }

        const { rows: otps } = await query(
            "SELECT * FROM otp_codes WHERE email = $1 AND code = $2 AND type = 'login' AND used = false AND expires_at > NOW()",
            [email, code]
        );
        if (otps.length === 0) {
            return res.status(400).json({ error: 'Invalid or expired verification code' });
        }

        // Mark OTP as used
        await query('UPDATE otp_codes SET used = true WHERE id = $1', [otps[0].id]);

        // Get user
        const { rows } = await query('SELECT * FROM users WHERE email = $1', [email]);
        if (rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }
        const user = rows[0];

        await recordLogin(user.id,'email_otp');
        const token = jwt.sign({ id: user.id, ver:user.auth_version||0 }, JWT_SECRET, { expiresIn: '7d' });

        // Update device tracking
        const userAgent = req.headers['user-agent'] || 'Unknown';
        const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'Unknown';
        const deviceHash = hashDevice(userAgent);

        const { rows: devices } = await query(
            'SELECT * FROM login_devices WHERE user_id = $1 AND device_hash = $2',
            [user.id, deviceHash]
        );

        if (devices.length === 0) {
            await query(
                'INSERT INTO login_devices (id, user_id, device_hash, device_info, ip_address) VALUES ($1, $2, $3, $4, $5)',
                [uuidv4(), user.id, deviceHash, userAgent, ip]
            );
        } else {
            await query(
                'UPDATE login_devices SET last_seen = NOW(), ip_address = $1 WHERE user_id = $2 AND device_hash = $3',
                [ip, user.id, deviceHash]
            );
        }

        // Clean up login OTPs
        await query("DELETE FROM otp_codes WHERE email = $1 AND type = 'login'", [email]);

        res.json({
            token,
            user: publicUser(user),
        });
    } catch (err) {
        console.error('Verify login OTP error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/forgot-password
router.post('/forgot-password', otpLimiter, async (req, res) => {
    try {
        const email = req.body.email?.toLowerCase();

        if (!email) {
            return res.status(400).json({ error: 'Email is required' });
        }

        const { rows } = await query('SELECT id FROM users WHERE email = $1 AND email_verified=true', [email]);
        if (rows.length === 0) {
            // Don't reveal if email exists or not (security)
            return res.json({
                message: OTP_DISABLED
                    ? 'If this email is registered, you can set a new password now.'
                    : 'If this email is registered, a reset code has been sent.',
                ...(OTP_DISABLED ? { otpDisabled: true } : {}),
            });
        }

        // OTP bypass: skip the emailed code and let the client go straight to the new password.
        if (OTP_DISABLED) {
            return res.json({
                message: 'If this email is registered, you can set a new password now.',
                otpDisabled: true,
            });
        }

        // Delete old reset OTPs
        await query("DELETE FROM otp_codes WHERE email = $1 AND type = 'reset'", [email]);

        const code = generateOTP();
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

        await query(
            'INSERT INTO otp_codes (id, email, code, type, expires_at) VALUES ($1, $2, $3, $4, $5)',
            [uuidv4(), email, code, 'reset', expiresAt]
        );

        await sendOTP(email, code, 'reset');

        res.json({ message: 'If this email is registered, a reset code has been sent.' });
    } catch (err) {
        console.error('Forgot password error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/reset-password
router.post('/reset-password', otpLimiter, async (req, res) => {
    try {
        const { code, newPassword } = req.body;
        const email = req.body.email?.toLowerCase();

        if (!email || !newPassword || (!OTP_DISABLED && !code)) {
            return res.status(400).json({ error: 'Email, code, and new password are required' });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // OTP bypass: no code was ever issued, so reset against the account itself.
        if (OTP_DISABLED) {
            const { rows: users } = await query('SELECT id FROM users WHERE email = $1', [email]);
            if (users.length === 0) {
                return res.status(400).json({ error: 'No account found for this email' });
            }
            const hashed = bcrypt.hashSync(newPassword, 10);
            await query('UPDATE users SET password = $1, auth_version=auth_version+1 WHERE email = $2', [hashed, email]);
            return res.json({ message: 'Password reset successful. You can now sign in with your new password.' });
        }

        const client=await pool.connect();
        try{
          await client.query('BEGIN');
          const owner=await client.query('SELECT id FROM users WHERE email=$1 AND email_verified=true FOR UPDATE',[email]);
          const otp=await client.query("DELETE FROM otp_codes WHERE email=$1 AND code=$2 AND type='reset' AND used=false AND expires_at>NOW() RETURNING id",[email,code]);
          if(!owner.rows.length||!otp.rows.length){await client.query('ROLLBACK');return res.status(400).json({error:'Invalid or expired reset code'});}
          await client.query('UPDATE users SET password=$1,auth_version=auth_version+1 WHERE email=$2',[bcrypt.hashSync(newPassword,10),email]);
          await client.query("DELETE FROM otp_codes WHERE email=$1 AND type IN ('reset','login')",[email]);await client.query('COMMIT');
        }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
        res.json({ message: 'Password reset successful. You can now sign in with your new password.' });
    } catch (err) {
        console.error('Reset password error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// GET /api/auth/me
router.get('/me', authenticateToken, async (req, res) => {
    try {
        const { rows } = await query('SELECT id, name, email, phone, photo, subscription_tier, subscription_expires_at, subscription_source, is_admin, email_verified, created_at FROM users WHERE id = $1', [req.userId]);
        if (rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }
        res.json(publicUser(rows[0]));
    } catch (err) {
        res.status(500).json({ error: 'Internal server error' });
    }
});

// PUT /api/auth/password — Change password
router.put('/password', authenticateToken, otpLimiter, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({ error: 'Current password and new password are required' });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ error: 'New password must be at least 6 characters' });
        }

        const { rows } = await query('SELECT * FROM users WHERE id = $1', [req.userId]);
        if (rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        const user = rows[0];
        
        // Handle OAuth users without password
        if (!user.password) {
            return res.status(400).json({ error: 'Set a password using Forgot Password and email verification.' });
        }

        const validPassword = bcrypt.compareSync(currentPassword, user.password);
        if (!validPassword) {
            return res.status(401).json({ error: 'Current password is incorrect' });
        }

        const hashedPassword = bcrypt.hashSync(newPassword, 10);
        const updated = await query('UPDATE users SET password = $1, auth_version=auth_version+1 WHERE id = $2 AND password=$3 RETURNING id', [hashedPassword, req.userId,user.password]);
        if(!updated.rowCount)return res.status(409).json({error:'Password changed elsewhere. Sign in again.'});

        res.json({ message: 'Password changed successfully' });
    } catch (err) {
        console.error('Change password error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// PUT /api/auth/profile — Update user profile details
router.put('/profile', authenticateToken, async (req, res) => {
    try {
        const { name, email, phone, photo } = req.body;
        const userId = req.userId;

        if (!name) {
            return res.status(400).json({ error: 'Name is required' });
        }

        if(email){const current=await query('SELECT email FROM users WHERE id=$1',[userId]);if(current.rows[0]?.email!==email.toLowerCase())return res.status(400).json({error:'Email changes require verification. Contact support.'});}
        // Update user
        const { rows: updated } = await query(
            'UPDATE users SET name = $1, email = COALESCE($2, email), phone = COALESCE($3, phone), photo = COALESCE($4, photo) WHERE id = $5 RETURNING id, name, email, phone, photo, subscription_tier, subscription_expires_at, subscription_source, is_admin, email_verified, created_at',
            [name, email?.toLowerCase() || null, phone || null, photo || null, userId]
        );

        if (updated.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        res.json({ message: 'Profile updated successfully', user: publicUser(updated[0]) });
    } catch (err) {
        console.error('Update profile error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Every table keyed by user_id. Most also cascade from users(id), but syncSchema() drops the
// FK on budgets (and databases created before the CASCADE clauses existed may lack others),
// so account deletion removes these rows explicitly instead of relying on the cascade.
const USER_DATA_TABLES = [
    'transactions', 'budgets', 'savings_goals', 'ai_chat_messages', 'settings',
    'login_devices', 'coupon_redemptions', 'page_analytics', 'payments',
    'categories', 'accounts',
];

async function revokeGoogleToken(token) {
    if (!token) return;
    try {
        await new OAuth2Client().revokeToken(token);
    } catch (err) {
        console.error('Google token revoke error:', err.message);
    }
}

// Fresh proof of mailbox ownership for irreversible deletion, including Google sign-in users.
const deletionDigest=(user,code)=>crypto.createHmac('sha256',JWT_SECRET).update('delete-account:'+user.id+':'+user.auth_version+':'+code).digest('hex');
router.post('/account/delete-code', authenticateToken, otpLimiter, async(req,res)=>{
    const client=await pool.connect();
    let user,code,id;
    try {
        await client.query('BEGIN');
        user=(await client.query('SELECT id,email,email_verified,auth_version FROM users WHERE id=$1 FOR UPDATE',[req.userId])).rows[0];
        if(!user?.email_verified){await client.query('ROLLBACK');return res.status(403).json({error:'Verify your email before requesting deletion, or contact support.'});}
        code=generateOTP(); id=uuidv4();
        await client.query("DELETE FROM otp_codes WHERE email=$1 AND type='account-delete'",[user.email]);
        await client.query("INSERT INTO otp_codes(id,email,code,type,expires_at) VALUES($1,$2,$3,'account-delete',NOW()+INTERVAL '5 minutes')",[id,user.email,deletionDigest(user,code)]);
        await client.query('COMMIT');
    } catch(err){await client.query('ROLLBACK');return res.status(500).json({error:'Could not prepare confirmation code'});}
    finally{client.release();}
    try{await sendOTP(user.email,code,'account-delete');res.json({message:'Confirmation code sent'});}
    catch{await query('DELETE FROM otp_codes WHERE id=$1',[id]);res.status(503).json({error:'Could not send email. Try again.'});}
});

// DELETE /api/auth/account — Delete user account and all data
router.delete('/account', authenticateToken, otpLimiter, async (req, res) => {
    try {
        const { code } = req.body || {};
        if(typeof code!=='string'||!/^\d{6}$/.test(code))return res.status(400).json({error:'A fresh email confirmation code is required'});

        const { rows } = await query('SELECT * FROM users WHERE id = $1', [req.userId]);
        if (rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }
        const user = rows[0];


        // Transaction images live in Cloudinary, not Postgres, so deleting the rows alone would
        // orphan them. Read the URLs now — they're unreachable once the transactions are gone.
        const { rows: photoRows } = await query(
            "SELECT DISTINCT photo FROM transactions WHERE user_id = $1 AND photo LIKE 'http%cloudinary%'",
            [req.userId]
        );

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const current=(await client.query('SELECT id,email,auth_version FROM users WHERE id=$1 FOR UPDATE',[req.userId])).rows[0];
            if(!current||current.auth_version!==user.auth_version||current.email!==user.email){await client.query('ROLLBACK');return res.status(401).json({error:'Session changed. Sign in again.'});}
            // Consume on the first attempt, even when incorrect. No unlimited per-code guessing.
            const challenge=(await client.query("DELETE FROM otp_codes WHERE email=$1 AND type='account-delete' AND used=false AND expires_at>NOW() RETURNING code",[current.email])).rows[0];
            if(!challenge||challenge.code!==deletionDigest(current,code)){await client.query('COMMIT');return res.status(400).json({error:'Invalid or expired code. Request a new code.'});}
            for (const table of USER_DATA_TABLES) {
                await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [req.userId]);
            }
            // Pending sign-up/login/reset codes are keyed by email, not user id.
            await client.query('DELETE FROM otp_codes WHERE email = $1', [user.email]);
            await client.query('DELETE FROM users WHERE id = $1', [req.userId]);
            await client.query('COMMIT');
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }

        // Best-effort cleanup of data held outside our database. The account is already gone at
        // this point, so a failure is logged rather than reported as a failed deletion (which
        // the user would retry against an account that no longer exists).
        await Promise.allSettled([
            ...photoRows.map((r) => deleteImage(r.photo)),
            revokeGoogleToken(user.google_drive_refresh_token),
        ]);

        res.json({ message: 'Account deleted successfully' });
    } catch (err) {
        console.error('Delete account error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/auth/upgrade-subscription — Upgrade user's subscription tier
router.post('/upgrade-subscription', authenticateToken, async (req, res) => {
    // Tiers come only from verified payments, coupons or admins, never self-service.
    return res.status(403).json({ error: 'Plan changes are handled through checkout' });
    try {
        const { tier } = req.body;
        if (!['Pro', 'Premium'].includes(tier)) {
            return res.status(400).json({ error: 'Invalid subscription tier' });
        }
        const { rows: updated } = await query(
            'UPDATE users SET subscription_tier = $1 WHERE id = $2 RETURNING id, name, email, phone, photo, subscription_tier, subscription_expires_at, subscription_source, is_admin, email_verified, created_at',
            [tier, req.userId]
        );
        if (updated.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }
        res.json({ message: `Successfully upgraded to ${tier}!`, user: publicUser(updated[0]) });
    } catch (err) {
        console.error('Upgrade subscription error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

export default router;
