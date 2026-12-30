import jwt from 'jsonwebtoken';
import {query} from '../db/index.js';

const JWT_SECRET_FALLBACK_ALLOWED = process.env.NODE_ENV !== 'production';
if (!process.env.JWT_SECRET && !JWT_SECRET_FALLBACK_ALLOWED) {
  throw new Error('JWT_SECRET environment variable must be set in production');
}
const JWT_SECRET = process.env.JWT_SECRET || 'fallback-secret-development';

/**
 * Shared JWT authentication middleware.
 * Extracts and verifies the Bearer token from the Authorization header.
 * Sets req.userId and req.user on success; returns 401/403 on failure.
 */
export function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token missing' });
  }

  jwt.verify(token, JWT_SECRET, {algorithms:["HS256"],maxAge:"7d"}, async (err, decoded) => {
    if (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    req.userId = decoded.id || decoded.userId;
    req.user = { ...decoded, id: req.userId };
    res.set('Cache-Control','no-store');
    try{const {rows}=await query('SELECT auth_version FROM users WHERE id=$1',[req.userId]);if(!rows[0]||Number(rows[0].auth_version)!==Number(decoded.ver||0))return res.status(401).json({error:'Session expired. Sign in again.'});next();}
    catch{res.status(503).json({error:'Could not verify session'});}
  });
}
