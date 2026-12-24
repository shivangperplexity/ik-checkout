import test from 'node:test';
import assert from 'node:assert/strict';
import { isNeon } from './db.js';

test('the database driver follows the address', () => {
  assert.equal(isNeon('postgres://u:p@ep-x-pooler.c-4.ap-southeast-1.aws.neon.tech/ikdata?sslmode=require'), true);
  assert.equal(isNeon('postgres://u:p@dpg-abc-a/ikdata'), false);
  assert.equal(isNeon('postgres://u:p@neon.tech.example.com/x'), false);
  assert.equal(isNeon('not a url'), false);
});

test('server: a visitor cannot fake his address, timers stay off by default', async () => {
  process.env.NODE_ENV = 'test'; delete process.env.CRON_ON;
  const { clientIp, startTimers } = await import('../host/server.js');
  assert.equal(clientIp({ 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9, 1.2.3.4' }), '1.2.3.4');
  assert.equal(clientIp({ 'x-forwarded-for': '5.6.7.8, 10.0.0.1' }), '5.6.7.8');
  assert.equal(clientIp({}, '::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(startTimers(), false);
});
