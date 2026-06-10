// Centralized configuration, validated once at startup. Importing this module
// reads the environment and exposes a frozen config object; call assertValid()
// from the entrypoint to fail fast on misconfiguration in production.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const bool = (v, dflt = false) => {
  if (v === undefined) return dflt;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
};

const env = process.env;
const nodeEnv = env.NODE_ENV || 'development';

export const config = Object.freeze({
  nodeEnv,
  isProduction: nodeEnv === 'production',
  isTest: nodeEnv === 'test',
  port: Number(env.PORT) || 3000,
  host: env.HOST || '0.0.0.0',
  dataDir: env.DATA_DIR || path.join(__dirname, '..', 'data'),

  // Auth: a single app password gates the whole UI/API. When unset in
  // non-production it runs open (with a loud warning) for local dev/tests.
  appPassword: env.APP_PASSWORD || '',
  sessionSecret: env.SESSION_SECRET || env.CRED_KEY || '',
  sessionTtlHours: Number(env.SESSION_TTL_HOURS) || 24 * 7,
  // Behind a TLS-terminating proxy the auth cookie should be Secure.
  trustProxy: bool(env.TRUST_PROXY, nodeEnv === 'production'),
  cookieSecure: bool(env.COOKIE_SECURE, nodeEnv === 'production'),

  // Credential encryption key (validated by lib/crypto.js on first use).
  credKey: env.CRED_KEY || '',

  // Outbound fetch safety. Private/loopback/link-local targets are blocked to
  // prevent SSRF; tests and trusted intranet deployments can opt out.
  allowPrivateHosts: bool(env.ALLOW_PRIVATE_HOSTS, false),
  outboundTimeoutMs: Number(env.OUTBOUND_TIMEOUT_MS) || 15000,
  maxResponseBytes: Number(env.MAX_RESPONSE_BYTES) || 5 * 1024 * 1024,

  // Rate limiting (per client IP).
  rateLimitWindowMs: Number(env.RATE_LIMIT_WINDOW_MS) || 60_000,
  rateLimitMax: Number(env.RATE_LIMIT_MAX) || 120,
  loginRateLimitMax: Number(env.LOGIN_RATE_LIMIT_MAX) || 10,

  logLevel: env.LOG_LEVEL || (nodeEnv === 'production' ? 'info' : 'debug')
});

// Throw on configuration that is unsafe for production. Returns a list of
// non-fatal warnings to log.
export function assertValid() {
  const errors = [];
  const warnings = [];

  if (config.isProduction) {
    if (!config.credKey) {
      errors.push('CRED_KEY is required in production (64 hex chars) so stored credentials survive restarts and are not protected by an ephemeral key.');
    }
    if (!config.appPassword) {
      errors.push('APP_PASSWORD is required in production — it gates access to the stored booking credentials.');
    }
    if (!config.sessionSecret) {
      errors.push('SESSION_SECRET (or CRED_KEY) is required in production to sign session cookies.');
    }
    if (config.allowPrivateHosts) {
      warnings.push('ALLOW_PRIVATE_HOSTS is enabled in production — outbound SSRF protection is OFF.');
    }
  } else {
    if (!config.appPassword) {
      warnings.push('APP_PASSWORD is not set — the app is running WITHOUT authentication (development mode).');
    }
    if (!config.credKey) {
      warnings.push('CRED_KEY is not set — a key file will be generated under DATA_DIR; set CRED_KEY for stable encryption.');
    }
  }

  if (config.credKey && !/^[0-9a-fA-F]{64}$/.test(config.credKey)) {
    errors.push('CRED_KEY must be exactly 64 hexadecimal characters (32 bytes).');
  }

  if (errors.length) {
    const err = new Error('Invalid configuration:\n  - ' + errors.join('\n  - '));
    err.warnings = warnings;
    throw err;
  }
  return warnings;
}
