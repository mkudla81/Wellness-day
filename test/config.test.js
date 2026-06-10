// Verifies the fail-fast configuration validation refuses to start an
// insecure production deployment.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Simulate production with required secrets missing — must throw.
process.env.NODE_ENV = 'production';
delete process.env.CRED_KEY;
delete process.env.APP_PASSWORD;
delete process.env.SESSION_SECRET;

const { assertValid } = await import('../lib/config.js');

test('production config rejects missing secrets', () => {
  assert.throws(
    () => assertValid(),
    /CRED_KEY|APP_PASSWORD|SESSION_SECRET/,
    'should refuse to start without required production secrets'
  );
});
