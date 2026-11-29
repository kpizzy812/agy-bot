import test from 'node:test';
import assert from 'node:assert/strict';
import { renderWorkerFirewall } from '../network-policy.mjs';

test('firewall applies to every worker UID and denies host, loopback and private destinations', () => {
  const rules = renderWorkerFirewall([1002, 1001], { v4: ['203.0.113.8'], v6: ['2001:db8::8'] });
  assert.match(rules, /meta skuid \{ 1001, 1002 \}/);
  assert.match(rules, /127\.0\.0\.0\/8/);
  assert.match(rules, /10\.0\.0\.0\/8/);
  assert.match(rules, /169\.254\.0\.0\/16/);
  assert.match(rules, /203\.0\.113\.8/);
  assert.match(rules, /2001:db8::8/);
  assert.match(rules, /fc00::\/7/);
  assert.match(rules, /127\.0\.0\.53 udp dport 53 accept/);
});

test('firewall rejects empty or root UID lists', () => {
  assert.throws(() => renderWorkerFirewall([]));
  assert.throws(() => renderWorkerFirewall([0]));
});
