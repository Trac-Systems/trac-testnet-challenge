import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { checkUdp, udpBlockedMessage, udpRefused } from '../src/udp-check.mjs';

test('a machine that allows UDP passes the loopback check', async () => {
  assert.deepEqual(await checkUdp(), { ok: true });
});

test('a refused UDP send is reported with its code and a plain message', async () => {
  const socket = () => Object.assign(new EventEmitter(), {
    bind(port, host, ready) { ready(); },
    address: () => ({ port: 40000 }),
    send(data, port, host, callback) { callback(Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })); },
    close() {},
  });
  const result = await checkUdp({ socket });
  assert.deepEqual(result, { ok: false, code: 'EPERM' });
  assert.equal(udpRefused(result), true);
  const message = udpBlockedMessage(result.code);
  assert.match(message, /does not let the app send UDP \(EPERM\)/);
  assert.match(message, /even on 127\.0\.0\.1/);
});

test('a datagram that never arrives times out instead of waiting forever', async () => {
  const socket = () => Object.assign(new EventEmitter(), {
    bind(port, host, ready) { ready(); },
    address: () => ({ port: 40001 }),
    send(data, port, host, callback) { callback(); },
    close() {},
  });
  const result = await checkUdp({ socket, timeoutMs: 50 });
  assert.deepEqual(result, { ok: false, code: 'ETIMEDOUT' });
  assert.equal(udpRefused(result), false);
});
