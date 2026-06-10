// Minimal structured logger. Emits one JSON object per line in production
// (friendly to log shippers) and compact human-readable lines in development.
// No dependencies; never logs secrets — callers pass already-safe fields.
import { config } from './config.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  const time = new Date().toISOString();
  if (config.isProduction) {
    process.stdout.write(JSON.stringify({ time, level, msg, ...fields }) + '\n');
  } else {
    const extra = fields && Object.keys(fields).length ? ' ' + JSON.stringify(fields) : '';
    const line = `${time} ${level.toUpperCase().padEnd(5)} ${msg}${extra}\n`;
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line);
  }
}

export const logger = {
  debug: (msg, fields) => emit('debug', msg, fields),
  info: (msg, fields) => emit('info', msg, fields),
  warn: (msg, fields) => emit('warn', msg, fields),
  error: (msg, fields) => emit('error', msg, fields)
};
