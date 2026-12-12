'use strict';
/*
 * 10. Admins: once a device becomes owner, only the owner and the admins it picks
 *    can change relays and relay roles. Other devices' changes, even forged and
 *    published straight to the relays, are ignored by every device.
 * Run: cd tests && npm test
 */
const { test, expect } = require('@playwright/test');
const { setupEnv, until } = require('./harness');

let env;
test.beforeEach(async () => { env = await setupEnv({ relays: 2 }); });
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && env) {
    for (const d of env.devices) {
      const st = await d.ev(() => ({ roles: NET.roles, relays: NET.relays.map(r => r.url), adm: ADM && Object.keys(ADM.admins).length, me: SIGN && SIGN.pub.slice(0, 12) })).catch(e => String(e));
      console.log('--- ' + d.name, JSON.stringify(st), '\n' + d.logs.slice(-20).join('\n'));
    }
  }
  if (env) await env.teardown();
});

const yes = d => d.ev(() => { window.confirm = () => true; });
const relayUrls = d => d.ev(() => NET.relays.map(r => r.url).sort());
const relayButtons = d => d.ev(() => [...document.querySelectorAll('#relay-list button')].map(b => b.textContent));

test('10. admins: only the owner and its admins can change relays and roles', async ({ browser }) => {
  const [r1, r2] = env.relays;
  const a = await env.device(browser, { name: 'Owner' });
  const b = await env.device(browser, { name: 'Bob' });
  const c = await env.device(browser, { name: 'Carol' });
  for (const d of [a, b, c]) await yes(d);

  // Before anyone is owner, every device can add relays (unchanged behaviour).
  for (const d of [a, b, c]) { await d.addRelay(r1.url, 'umbrel-1'); await d.addRelay(r2.url, 'umbrel-2'); }
  for (const d of [a, b, c]) await d.waitFor(() => [...links].filter(l => l.type === 'relay').length === 2);
  expect(await c.ev(() => canAdmin())).toBe(true);

  // The owner claims the code; everyone learns who the owner is.
  expect(await a.ev(() => becomeOwner())).toBe(true);
  const ownerPub = await a.ev(() => SIGN.pub);
  for (const d of [b, c]) await d.waitFor(p => !!ADM && ADM.owner === p, ownerPub);
  expect(await b.ev(() => canAdmin())).toBe(false);
  expect(await a.ev(() => canAdmin())).toBe(true);

  // Bob's controls are off: no Remove / Make main buttons, Add relay and role buttons disabled.
  await b.ev(() => renderNet());
  expect(await relayButtons(b)).toEqual([]);
  expect(await b.ev(() => ['relay-add', 'role-main', 'role-backup'].every(id => document.getElementById(id).disabled))).toBe(true);
  expect((await relayButtons(a)).filter(t => t === 'Remove').length).toBe(2);

  // Bob calls the app code directly: the change is refused and undone locally.
  expect(await b.ev(async url => { NET.relays = NET.relays.filter(r => r.url !== url); return saveNet(); }, r2.url)).toBe(false);
  expect(await relayUrls(b)).toEqual([r1.url, r2.url].sort());
  await b.ev(() => setThisDeviceRole('main'));
  expect(await b.ev(() => NET.roles['dev:' + deviceId()])).toBeUndefined();

  // Bob forges a relay list signed with his own key and sends it out, plus a fake admin list
  // naming himself owner. Both reach the relays; Owner and Carol ignore them.
  const forgedAt = await b.ev(async url => {
    const at = Date.now() + 1000;
    const pack = await encJSON(KEY, { relays: NET.relays.filter(r => r.url !== url), roles: {}, names: {} });
    const net = await signRec({ id: 'net', iv: pack.iv, data: pack.data, updatedAt: at, deleted: false });
    const k = await signKey();
    const ap = await encJSON(KEY, { owner: k.pub, admins: { [k.pub]: { name: 'Bob' } } });
    const adm = await signRec({ id: 'admins', iv: ap.iv, data: ap.data, updatedAt: at, deleted: false });
    const unsigned = { id: 'net', iv: pack.iv, data: pack.data, updatedAt: at + 1, deleted: false };
    publish([withKind('config', net), withKind('config', adm), withKind('config', unsigned)]);
    return at;
  }, r2.url);
  await until(async () => ((await r1.digest(env.room))['config:net'] || [0])[0] >= forgedAt, { what: 'forged record at the relay' });
  await c.page.waitForTimeout(2000);
  for (const d of [a, c]) {
    expect(await relayUrls(d)).toEqual([r1.url, r2.url].sort());
    expect(await d.ev(() => ADM.owner)).toBe(ownerPub);
  }

  // The owner makes Bob an admin. Bob can now remove a relay, and every device follows.
  const bid = await b.deviceId();
  await a.waitFor(id => DEVKEYS.has(id), bid);
  expect(await a.ev(id => setAdmin(id, true), bid)).toBe(true);
  await b.waitFor(() => canAdmin());
  await b.ev(() => renderNet());
  expect((await relayButtons(b)).filter(t => t === 'Remove').length).toBe(2);
  expect(await b.ev(async url => { NET.relays = NET.relays.filter(r => r.url !== url); delete NET.roles['relay:' + url]; return saveNet(); }, r2.url)).toBe(true);
  for (const d of [a, c]) await d.waitFor(u => NET.relays.length === 1 && NET.relays[0].url === u, r1.url);

  // Only the owner manages admins: Bob (admin) can't make Carol an admin.
  const cid = await c.deviceId();
  await b.waitFor(id => DEVKEYS.has(id), cid);
  expect(await b.ev(id => setAdmin(id, false), cid)).toBe(false);

  // The owner takes Bob's admin rights back.
  expect(await a.ev(id => setAdmin(id, false), bid)).toBe(true);
  await b.waitFor(() => !canAdmin());

  // A device that joins later learns the owner and has no admin rights.
  const d = await env.device(browser, { name: 'Dave', defaultRelays: [{ url: r1.url, name: 'umbrel-1', role: 'main' }] });
  await d.waitFor(p => !!ADM && ADM.owner === p, ownerPub);
  expect(await d.ev(() => canAdmin())).toBe(false);
  expect(await relayUrls(d)).toEqual([r1.url]);
});
