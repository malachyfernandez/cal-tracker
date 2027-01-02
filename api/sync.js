const crypto = require('crypto');
const { put, get } = require('@vercel/blob');

function getHmacSecret() {
  const base = process.env.SYNC_TOKEN_SECRET || process.env.BLOB_READ_WRITE_TOKEN || '';
  if (!base) throw new Error('NO_BLOB_CONFIG');
  return crypto.createHash('sha256').update('pulse_pace_sync_v1:' + base).digest();
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function emailKey(email) {
  return crypto.createHash('sha256').update(normalizeEmail(email)).digest('hex').slice(0, 32);
}

function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return { salt, hash: derived };
}

function verifyPassword(password, saltHex, expectedHex) {
  const derived = crypto.scryptSync(String(password), saltHex, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signToken(email) {
  const payload = Buffer.from(JSON.stringify({
    email: normalizeEmail(email),
    iat: Date.now()
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', getHmacSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', getHmacSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return obj && obj.email ? obj : null;
  } catch {
    return null;
  }
}

async function readBlobJson(pathname) {
  try {
    const res = await get(pathname, { access: 'private' });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    const txt = await new Response(res.stream).text();
    return JSON.parse(txt);
  } catch (err) {
    const msg = String((err && err.message) || err || '');
    if (msg.includes('BlobNotFound') || msg.includes('404') || msg.includes('not found')) return null;
    throw err;
  }
}

async function writeBlobJson(pathname, obj) {
  await put(pathname, JSON.stringify(obj), {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return res.status(503).json({ error: 'Cloud storage not configured on server.' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const action = String(body.action || '').trim();

  try {
    if (action === 'signup' || action === 'signin') {
      const email = normalizeEmail(body.email);
      const password = String(body.password || '');
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Enter a valid email address.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      }

      const accPath = `accounts/${emailKey(email)}.json`;
      const statePath = `states/${emailKey(email)}.json`;
      const existing = await readBlobJson(accPath);

      if (action === 'signup') {
        if (existing) {
          return res.status(409).json({ error: 'Account already exists. Tap Sign In instead.' });
        }
        const { salt, hash } = hashPassword(password);
        await writeBlobJson(accPath, { email, salt, hash, createdAt: Date.now() });
        const token = signToken(email);
        if (body.state && typeof body.state === 'object') {
          await writeBlobJson(statePath, { state: body.state, updatedAt: Date.now() });
        }
        return res.status(200).json({ ok: true, email, token, state: body.state || null, updatedAt: Date.now() });
      }

      if (!existing) {
        return res.status(404).json({ error: 'No account found for that email. Tap Create Account first.' });
      }
      if (!verifyPassword(password, existing.salt, existing.hash)) {
        return res.status(401).json({ error: 'Incorrect password.' });
      }
      const token = signToken(email);
      const saved = await readBlobJson(statePath);
      return res.status(200).json({
        ok: true,
        email,
        token,
        state: saved ? saved.state : null,
        updatedAt: saved ? saved.updatedAt : null
      });
    }

    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : String(body.token || '');
    const session = verifyToken(bearer);
    if (!session) {
      return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    }

    const statePath = `states/${emailKey(session.email)}.json`;

    if (action === 'me' || action === 'pull') {
      const saved = await readBlobJson(statePath);
      return res.status(200).json({
        ok: true,
        email: session.email,
        state: saved ? saved.state : null,
        updatedAt: saved ? saved.updatedAt : null
      });
    }

    if (action === 'push') {
      if (!body.state || typeof body.state !== 'object') {
        return res.status(400).json({ error: 'Missing state payload.' });
      }
      const updatedAt = Date.now();
      await writeBlobJson(statePath, { state: body.state, updatedAt });
      return res.status(200).json({ ok: true, email: session.email, updatedAt });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    return res.status(500).json({ error: err && err.message ? err.message : 'Sync failed.' });
  }
};
