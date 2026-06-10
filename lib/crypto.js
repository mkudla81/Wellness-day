// Encryption-at-rest for stored booking-site credentials (AES-256-GCM).
// The key comes from CRED_KEY (64 hex chars) if set; otherwise one is
// generated on first use and kept in data/.secret-key with owner-only
// permissions. Plaintext passwords never touch db.json and are never
// returned by the API.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const KEY_FILE = path.join(DATA_DIR, '.secret-key');

let cachedKey = null;

function getKey() {
  if (cachedKey) return cachedKey;
  if (process.env.CRED_KEY) {
    const key = Buffer.from(process.env.CRED_KEY, 'hex');
    if (key.length !== 32) throw new Error('CRED_KEY must be 64 hex characters (32 bytes).');
    cachedKey = key;
    return cachedKey;
  }
  try {
    cachedKey = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');
    if (cachedKey.length === 32) return cachedKey;
  } catch {
    // fall through to generate
  }
  cachedKey = crypto.randomBytes(32);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(KEY_FILE, cachedKey.toString('hex'), { mode: 0o600 });
  return cachedKey;
}

export function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
}

export function decrypt(box) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(box.data, 'base64')),
    decipher.final()
  ]).toString('utf8');
}
