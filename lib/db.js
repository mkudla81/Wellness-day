// Tiny JSON-file datastore. Single-user app, low write volume — a flat file
// keeps the project dependency-free and easy to inspect/back up.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const EMPTY = {
  user: { name: '', email: '', phone: '' },
  providers: [],
  wellnessDays: [],
  credentials: []
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    cache = structuredClone(EMPTY);
  }
  for (const key of Object.keys(EMPTY)) {
    if (!(key in cache)) cache[key] = structuredClone(EMPTY[key]);
  }
  return cache;
}

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  // Keep the previous good copy, then write atomically: write temp, flush to
  // disk, and rename over the target so readers never see a partial file.
  if (fs.existsSync(DB_FILE)) {
    try {
      fs.copyFileSync(DB_FILE, DB_FILE + '.bak');
    } catch {
      // best-effort backup
    }
  }
  const tmp = DB_FILE + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(cache, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, DB_FILE);
}

export const db = {
  id: () => crypto.randomUUID(),

  getUser: () => load().user,
  setUser(user) {
    load().user = { ...load().user, ...user };
    save();
    return load().user;
  },

  listProviders: () => load().providers,
  getProvider: (id) => load().providers.find((p) => p.id === id),
  addProvider(provider) {
    load().providers.push(provider);
    save();
    return provider;
  },
  updateProvider(id, patch) {
    const p = db.getProvider(id);
    if (!p) return null;
    Object.assign(p, patch);
    save();
    return p;
  },
  deleteProvider(id) {
    const list = load().providers;
    const i = list.findIndex((p) => p.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    save();
    return true;
  },

  listCredentials: () => load().credentials,
  getCredential: (id) => load().credentials.find((c) => c.id === id),
  addCredential(cred) {
    load().credentials.push(cred);
    save();
    return cred;
  },
  updateCredential(id, patch) {
    const c = db.getCredential(id);
    if (!c) return null;
    Object.assign(c, patch);
    save();
    return c;
  },
  deleteCredential(id) {
    const list = load().credentials;
    const i = list.findIndex((c) => c.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    save();
    return true;
  },

  listWellnessDays: () => load().wellnessDays,
  getWellnessDay: (id) => load().wellnessDays.find((d) => d.id === id),
  addWellnessDay(day) {
    load().wellnessDays.push(day);
    save();
    return day;
  },
  updateWellnessDay(id, patch) {
    const d = db.getWellnessDay(id);
    if (!d) return null;
    Object.assign(d, patch);
    save();
    return d;
  },
  deleteWellnessDay(id) {
    const list = load().wellnessDays;
    const i = list.findIndex((d) => d.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    save();
    return true;
  }
};
