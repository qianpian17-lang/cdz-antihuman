import assert from 'node:assert/strict';
import WebSocket from '../relay-server/node_modules/ws/wrapper.mjs';
import { startRelayServer } from '../relay-server/src/index.js';

const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
const url = `ws://127.0.0.1:${relay.port}/`;
const nodeId = 'relay-security-test';
const secret = 'test-secret-not-in-url';
const opened = [];

function createSocket(targetUrl = url) {
  const ws = new WebSocket(targetUrl);
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw));
    messages.push(parsed);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (waiters[index].predicate(parsed)) {
        const [{ resolve, timer }] = waiters.splice(index, 1);
        clearTimeout(timer);
        resolve(parsed);
      }
    }
  });
  const open = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const waitFor = (predicate, timeoutMs = 2_000) => {
    const found = messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for relay message'));
        }, timeoutMs)
      };
      waiters.push(waiter);
    });
  };
  return { ws, messages, open, waitFor };
}

try {
  assert.equal(relay.secure, false);
  const host = createSocket();
  opened.push(host.ws);
  await host.open;
  assert.equal(new URL(host.ws.url).search, '', 'Host credentials must not be placed in URL query');
  host.ws.send(JSON.stringify({ relayType: 'auth', role: 'host', nodeId, secret }));
  await host.waitFor((message) => message.relayType === 'auth_ok' && message.role === 'host');
  await host.waitFor((message) => message.relayType === 'host_ready');

  const client = createSocket();
  opened.push(client.ws);
  await client.open;
  assert.equal(new URL(client.ws.url).search, '', 'Client credentials must not be placed in URL query');
  client.ws.send(JSON.stringify({ relayType: 'auth', role: 'client', nodeId, clientId: 'client-1', secret }));
  await client.waitFor((message) => message.relayType === 'auth_ok' && message.role === 'client');
  await host.waitFor((message) => message.relayType === 'client_connected' && message.clientId === 'client-1');

  client.ws.send(JSON.stringify({ type: 'test', payload: 'relay-roundtrip' }));
  const forwarded = await host.waitFor((message) => message.relayType === 'to_host' && message.clientId === 'client-1');
  assert.equal(JSON.parse(forwarded.payload).payload, 'relay-roundtrip');

  const wrongSecret = createSocket();
  opened.push(wrongSecret.ws);
  await wrongSecret.open;
  wrongSecret.ws.send(JSON.stringify({ relayType: 'auth', role: 'client', nodeId, clientId: 'bad-client', secret: 'wrong' }));
  const rejected = await wrongSecret.waitFor((message) => message.relayType === 'auth_error');
  assert.equal(rejected.code, 'INVALID_CREDENTIALS');

  const missingAuth = createSocket();
  opened.push(missingAuth.ws);
  await missingAuth.open;
  const closed = new Promise((resolve) => missingAuth.ws.once('close', (code) => resolve(code)));
  missingAuth.ws.send(JSON.stringify({ type: 'not-auth' }));
  const code = await closed;
  assert.equal(code, 4003);
  console.log('[PASS] relay first-message auth, URL secret removal, routing, and rejection');
} finally {
  for (const ws of opened) {
    if (ws.readyState < WebSocket.CLOSING) ws.close();
  }
  await relay.close();
}
