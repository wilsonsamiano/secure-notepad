'use strict';
/*
 * Browser-only sync: a device needs nothing but the sync code.
 *   7. built-in relays: two devices that never add a relay sync through the
 *      relays built into the app, including a device that was offline
 *   8. public relays (PUBLIC=yes, as behind Tailscale Funnel): devices sync,
 *      relay links need the secret and never come in through Funnel, and
 *      strangers cannot make the relay store unlimited new sync codes
 * Run: cd tests && npm test
 */
const { test, expect } = require('@playwright/test');
const WebSocket = require('../relay/node_modules/ws');
const { setupEnv, until } = require('./harness');

let env;
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && env) {
    for (const d of env.devices) console.log('--- ' + d.name + '\n' + d.logs.slice(-20).join('\n'));
    for (const r of env.relays) console.log('--- ' + r.name + '\n' + r.out.slice(-2000));
  }
  if (env) await env.teardown();
  env = null;
});

const builtins = () => [{ url: env.relays[0].url, name: 'dell', role: 'main' }, { url: env.relays[1].url, name: 'surface', role: 'backup' }];
const relayCount = d => d.ev(() => [...links].filter(l => l.type === 'relay').length);

test('7. built-in relays: devices sync with only the sync code', async ({ browser }) => {
  env = await setupEnv({ relays: 2 });
  const a = await env.device(browser, { name: 'Alice', defaultRelays: builtins() });
  await a.waitFor(() => [...links].filter(l => l.type === 'relay').length === 2);
  expect(await a.ev(() => activeRelay())).toMatchObject({ role: 'main' });

  const id = await a.addNote('From a fresh phone', 'no setup needed');
  for (const r of env.relays) await until(async () => (await r.digest(env.room))['note:' + id], { what: r.name + ' to store the note' });
  await a.stopSync();                       // Alice goes offline before Bob ever opens MavPad

  const b = await env.device(browser, { name: 'Bob', defaultRelays: builtins() });
  await b.waitNote(id, 'no setup needed');
  await b.sendChat('got it');
  await a.startSync();
  await a.waitChatCount(1);
  expect(await relayCount(b)).toBe(2);
});

test('8. public relays: devices sync, relay links are guarded, new sync codes are capped', async ({ browser }) => {
  env = await setupEnv({ relays: 2, relayEnv: { PUBLIC: 'yes', NEW_ROOMS_PER_HOUR: '3' } });
  const [r1] = env.relays;
  await until(async () => (await r1.status()).peers >= 1, { what: 'the two public relays to link (with the secret)' });
  expect(await r1.status()).toMatchObject({ public: true });

  const a = await env.device(browser, { name: 'Alice', defaultRelays: builtins() });
  const b = await env.device(browser, { name: 'Bob', defaultRelays: builtins() });
  const id = await a.addNote('Public relay', 'still ciphertext');
  await b.waitNote(id, 'still ciphertext');

  // A stranger cannot pose as a relay: wrong secret, or the right one through Funnel.
  const tryRelay = (secret, headers = {}) => new Promise(res => {
    const ws = new WebSocket(r1.url, { headers });
    let got = null;
    ws.on('open', () => ws.send(JSON.stringify({ t: 'rhello', name: 'stranger', secret })));
    ws.on('message', b => { const m = JSON.parse(b); if (m.t === 'rhave') got = m; });
    ws.on('close', code => res({ code, got }));
    ws.on('error', () => {});
    setTimeout(() => { ws.close(); }, 1500);
  });
  expect(await tryRelay('wrong')).toMatchObject({ code: 4003, got: null });
  expect(await tryRelay('test-secret', { 'Tailscale-Funnel-Request': '?1' })).toMatchObject({ code: 4003, got: null });

  // New sync codes are capped (NEW_ROOMS_PER_HOUR=3 here; this test's code used one).
  const stored = [];
  for (let i = 0; i < 4; i++) {
    const room = 'mvr-stranger-' + i;
    await new Promise(res => {
      const ws = new WebSocket(r1.url);
      ws.on('open', () => {
        ws.send(JSON.stringify({ t: 'join', room }));
        ws.send(JSON.stringify({ t: 'recs', recs: [{ kind: 'note', id: 'x' + i, updatedAt: Date.now(), iv: 'aa', data: 'bb' }] }));
        setTimeout(() => { ws.close(); res(); }, 300);
      });
    });
    stored.push(Object.keys(await r1.digest(room)).length);
  }
  expect(stored).toEqual([1, 1, 0, 0]);
  // The real sync code keeps working after the cap is hit.
  const id2 = await b.addNote('After the cap', 'still syncs');
  await a.waitNote(id2, 'still syncs');
});
