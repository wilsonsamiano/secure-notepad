'use strict';
/*
 * MavPad sync test matrix.
 *   1. both relays up
 *   2. one relay down (backup takes over, the main catches up when it returns)
 *   3. both relays down (a device becomes the temporary relay; offline changes queue)
 *   4. role changes (set main / backup relay; a new main pulls a full copy first)
 *   5. newest write wins on conflicts (and a later delete wins over an older edit)
 *   6. chat is append-only and keeps the name each message was sent with
 * Run: cd tests && npm test
 */
const { test, expect } = require('@playwright/test');
const { setupEnv, until } = require('./harness');

let env;
test.beforeEach(async () => { env = await setupEnv({ relays: 2 }); });
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && env) {
    for (const d of env.devices) {
      const net = await d.ev(() => ({ links: [...links].map(l => l.type + ':' + (l.url || l.label) + (l.type === 'relay' ? ' ws=' + [...relayState.values()].map(st => st.link === l ? st.ws.readyState : '').join('') : '')), rs: [...relayState].map(([u, st]) => u + ' ' + st.status + ' ' + (st.ws && st.ws.readyState)), mesh: { role: mesh.role, err: mesh.err, log: mesh.log.slice(-15) }, roles: NET.roles })).catch(e => String(e));
      console.log('--- ' + d.name, JSON.stringify(net, null, 1), '\n' + d.logs.slice(-20).join('\n'));
    }
    for (const r of env.relays) console.log('--- ' + r.name + '\n' + r.out.slice(-2000));
  }
  if (env) await env.teardown();
});

/* Both devices know both relays; the first added is the main relay. */
async function addRelays(...devs) {
  const [r1, r2] = env.relays;
  for (const d of devs) { await d.addRelay(r1.url, 'umbrel-1'); await d.addRelay(r2.url, 'umbrel-2'); }
  for (const d of devs) await d.waitFor(n => [...links].filter(l => l.type === 'relay').length === n, env.relays.length);
}
const relayLinks = d => d.ev(() => [...links].filter(l => l.type === 'relay').map(l => l.url).sort());

test('1. both relays up: notes and chat reach the other device and both relays', async ({ browser }) => {
  const a = await env.device(browser, { name: 'Alice' });
  const b = await env.device(browser, { name: 'Bob' });
  await addRelays(a, b);
  expect(await a.ev(() => activeRelay())).toMatchObject({ role: 'main' });

  const id = await a.addNote('Shopping', 'milk and eggs');
  await b.waitNote(id, 'milk and eggs');
  await b.sendChat('hello from Bob');
  await a.waitChatCount(1);
  expect((await a.chat())[0]).toMatchObject({ name: 'Bob', text: 'hello from Bob' });

  // Both relays hold the note and the chat message (as ciphertext).
  for (const r of env.relays) {
    await until(async () => { const d = await r.digest(env.room); return d['note:' + id] && Object.keys(d).some(k => k.startsWith('chat:')); }, { what: r.name + ' to store the note and chat' });
  }
  // The relays never see plaintext.
  for (const r of env.relays) {
    const raw = require('fs').readdirSync(r.dataDir, { recursive: true }).filter(f => f.endsWith('.json')).map(f => require('fs').readFileSync(require('path').join(r.dataDir, f), 'utf8')).join('');
    expect(raw).not.toContain('milk and eggs');
    expect(raw).not.toContain('hello from Bob');
  }
});

test('2. one relay down: the backup takes over and the main catches up when it returns', async ({ browser }) => {
  const [main, backup] = env.relays;
  const a = await env.device(browser, { name: 'Alice' });
  const b = await env.device(browser, { name: 'Bob' });
  await addRelays(a, b);

  await main.stop();
  for (const d of [a, b]) await d.waitFor(url => ![...links].some(l => l.url === url), main.url);
  const act = await b.ev(() => activeRelay());
  expect(act).toMatchObject({ role: 'backup', mainDown: true });
  expect(act.ent).toBe('relay:' + backup.url);

  const id = await a.addNote('While main was down', 'written through the backup');
  await b.waitNote(id, 'written through the backup');
  await a.sendChat('main is down');
  await b.waitChatCount(1);

  await main.start();
  // The main relay gets what it missed (from the backup relay and from the devices).
  await until(async () => { const d = await main.digest(env.room); return d['note:' + id] && Object.keys(d).some(k => k.startsWith('chat:')); }, { timeout: 60000, what: 'main relay to catch up' });
  for (const d of [a, b]) await d.waitFor(url => [...links].some(l => l.url === url), main.url, 60000);
  expect(await b.ev(() => activeRelay())).toMatchObject({ role: 'main' });
});

test('2b. relays copy to each other: a write that reached only one relay reaches the other', async ({ browser }) => {
  const [r1, r2] = env.relays;
  const a = await env.device(browser, { name: 'Alice' });
  await addRelays(a);
  await r2.stop();
  await a.waitFor(url => ![...links].some(l => l.url === url), r2.url);
  const id = await a.addNote('Only on relay 1', 'copied later');
  await until(async () => (await r1.digest(env.room))['note:' + id], { what: 'relay 1 to store the note' });
  await a.stopSync();                    // the device leaves; only relay 1 can fill relay 2 in
  await r2.start();
  await until(async () => (await r2.digest(env.room))['note:' + id], { timeout: 30000, what: 'relay 2 to get the note from relay 1' });

  // A fresh device that only reaches relay 2 gets the note.
  await r1.stop();
  const c = await env.device(browser, { name: 'Carol' });
  await c.addRelay(r2.url, 'umbrel-2');
  await c.waitNote(id, 'copied later');
});

test('3. both relays down: a device becomes the temporary relay, offline changes queue and go out later', async ({ browser }) => {
  const a = await env.device(browser, { name: 'Alice', mesh: true });
  const b = await env.device(browser, { name: 'Bob', mesh: true });
  const c = await env.device(browser, { name: 'Carol', mesh: true });
  await addRelays(a, b, c);
  for (const r of env.relays) await r.stop();
  for (const d of [a, b, c]) await d.waitFor(() => ![...links].some(l => l.type === 'relay'), undefined, 30000);

  // One device holds the hub; the others link to it.
  await until(async () => {
    const roles = await Promise.all([a, b, c].map(d => d.ev(() => mesh.role)));
    return roles.filter(r => r === 'hub').length === 1 && roles.filter(r => r === 'member').length === 2;
  }, { timeout: 60000, what: 'one hub and two members' });
  for (const d of [a, b, c]) await d.waitFor(() => [...links].some(l => l.type === 'device'), undefined, 60000);

  const id = await a.addNote('Relays are down', 'device mesh carries this');
  await b.waitNote(id, 'device mesh carries this');
  await c.waitNote(id, 'device mesh carries this');

  // Carol goes offline, keeps working; the changes wait on her device.
  await c.stopSync();
  await c.sendChat('typed while offline');
  const cid = await c.addNote('Offline note', 'queued on Carol');
  await c.editNote(id, 'Carol edited this offline');
  expect(await c.ev(() => links.size)).toBe(0);
  await a.page.waitForTimeout(1500);
  expect(await a.noteText(cid)).toBeNull();

  await c.startSync();
  for (const d of [a, b]) {
    await d.waitNote(cid, 'queued on Carol', 60000);
    await d.waitNote(id, 'Carol edited this offline', 60000);
    await d.waitChatCount(1, 60000);
  }

  // Relays come back and get everything written while they were down.
  for (const r of env.relays) await r.start();
  for (const r of env.relays) {
    await until(async () => { const d = await r.digest(env.room); return d['note:' + id] && d['note:' + cid] && Object.keys(d).some(k => k.startsWith('chat:')); }, { timeout: 60000, what: r.name + ' to catch up after the outage' });
  }
});

test('3b. a device that was offline gets missed changes from a relay when it returns', async ({ browser }) => {
  const a = await env.device(browser, { name: 'Alice' });
  const b = await env.device(browser, { name: 'Bob' });
  await addRelays(a, b);
  await b.stopSync();
  const id = await a.addNote('Sent while Bob was away', 'stored on the relays');
  await a.sendChat('you missed this');
  await until(async () => (await env.relays[0].digest(env.room))['note:' + id], { what: 'relay to store the note' });
  await a.close(); env.devices.splice(env.devices.indexOf(a), 1);   // Alice is gone too
  // Bob also writes while offline, and reloads the app before reconnecting: the change must survive.
  const bid = await b.addNote('Bob offline', 'kept across a reload');
  await b.page.reload();
  await b.waitFor(() => !!KEY);
  expect(await b.ev(() => syncWanted)).toBe(false);
  await b.startSync();
  await b.waitNote(id, 'stored on the relays');
  await b.waitChatCount(1);
  for (const r of env.relays) await until(async () => (await r.digest(env.room))['note:' + bid], { what: r.name + ' to get the note Bob wrote offline' });
});

test('4. role changes: set main / backup relay, and a new main pulls a full copy first', async ({ browser }) => {
  const [r1, r2] = env.relays;
  const a = await env.device(browser, { name: 'Alice', mesh: true });
  const b = await env.device(browser, { name: 'Bob', mesh: true });
  await addRelays(a, b);
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await a.addNote('Note ' + i, 'body ' + i));
  for (const id of ids) await b.waitNote(id, await a.noteText(id));

  // Swap the relay roles from Bob: relay 2 becomes main, relay 1 drops to backup.
  await b.ev(async url => { setRoleLocal(relayEnt(url), 'main'); await saveNet(); }, r2.url);
  await a.waitFor(([r1, r2]) => NET.roles['relay:' + r2] === 'main' && NET.roles['relay:' + r1] === 'backup', [r1.url, r2.url]);

  // A brand-new device joins and makes itself the main relay. Before it takes the role it must hold every note.
  const d = await env.device(browser, { name: 'Dave', mesh: true });
  await d.waitFor(() => [...links].some(l => l.type === 'relay'), undefined, 30000);
  const did = await d.deviceId();
  await d.ev(() => setThisDeviceRole('main'));
  const have = await d.ev(ids => ids.filter(id => notes.has(id)).length, ids);
  expect(have).toBe(ids.length);

  // Everyone sees Dave as main; the old main relay (relay 2) is now a backup; only one main.
  for (const x of [a, b, d]) {
    await x.waitFor(([did, r2]) => NET.roles['dev:' + did] === 'main' && NET.roles['relay:' + r2] === 'backup' && Object.values(NET.roles).filter(r => r === 'main').length === 1, [did, r2.url]);
  }
  expect(await a.ev(did => NET.names['dev:' + did], did)).toBe('Dave');

  // With the relays gone, Dave (main) wins the hub election.
  for (const r of env.relays) await r.stop();
  await until(async () => (await d.ev(() => mesh.role)) === 'hub', { timeout: 90000, what: 'Dave to hold the hub' });
  const id2 = await a.addNote('Through Dave', 'Dave relays this');
  await b.waitNote(id2, 'Dave relays this', 60000);

  // Bob takes a backup role, then steps back to member.
  await b.ev(() => setThisDeviceRole('backup'));
  const bid = await b.deviceId();
  await a.waitFor(bid => NET.roles['dev:' + bid] === 'backup', bid, 60000);
  await b.ev(() => setThisDeviceRole('member'));
  await a.waitFor(bid => !NET.roles['dev:' + bid], bid, 60000);
});

test('5. conflicts: the newest write wins on every device and relay', async ({ browser }) => {
  const a = await env.device(browser, { name: 'Alice' });
  const b = await env.device(browser, { name: 'Bob' });
  await addRelays(a, b);
  const id = await a.addNote('Shared', 'v0');
  await b.waitNote(id, 'v0');

  // Both go offline and edit the same note; Bob's edit is the later one.
  await a.stopSync(); await b.stopSync();
  await a.editNote(id, 'Alice offline edit');
  await a.page.waitForTimeout(50);
  await b.editNote(id, 'Bob later edit');
  // Alice reconnects first, so her older edit reaches the relays first.
  await a.startSync();
  await until(async () => (await env.relays[0].digest(env.room))['note:' + id][0] > 0, { what: 'relay' });
  await a.page.waitForTimeout(1000);
  await b.startSync();
  await a.waitNote(id, 'Bob later edit');
  await b.waitNote(id, 'Bob later edit');
  const t = await b.ev(id => notes.get(id).updatedAt, id);
  for (const r of env.relays) await until(async () => (await r.digest(env.room))['note:' + id][0] === t, { what: r.name + ' to keep the newest edit' });

  // An older edit arriving late never overwrites a newer one.
  await a.stopSync();
  await a.editNote(id, 'Alice newest');
  await b.editNote(id, 'Bob stale?');                   // b is online; this is newer than Alice's... until Alice edits again
  await a.editNote(id, 'Alice newest of all');
  await a.startSync();
  await b.waitNote(id, 'Alice newest of all');
  await a.waitNote(id, 'Alice newest of all');

  // A delete made after an edit wins.
  await b.stopSync();
  await b.editNote(id, 'Bob edit before delete');
  await a.page.waitForTimeout(50);
  await a.deleteNote(id);
  await b.startSync();
  await b.waitNote(id, null);
  await a.page.waitForTimeout(1000);
  expect(await a.noteText(id)).toBeNull();

  // Same timestamp on an edit and a delete: the delete wins everywhere.
  const id2 = await a.addNote('Tie', 'tie body');
  await b.waitNote(id2, 'tie body');
  const ts = await a.ev(id => notes.get(id).updatedAt, id2);
  await b.ev(async ([id, ts]) => {
    await ingest([{ kind: 'note', id, topicId: 'general', iv: '', data: '', updatedAt: ts, deleted: true }], null);
  }, [id2, ts]);
  await a.waitNote(id2, null);
  await b.waitNote(id2, null);
  for (const r of env.relays) await until(async () => (await r.digest(env.room))['note:' + id2][1] === 1, { what: r.name + ' to keep the delete' });
});

test('6. chat is append-only and keeps the name each message was sent with', async ({ browser }) => {
  const a = await env.device(browser, { name: 'Alice' });
  const b = await env.device(browser, { name: 'Bob' });
  await addRelays(a, b);

  await a.sendChat('first, as Alice');
  await a.setName('Alicia');
  await a.sendChat('second, as Alicia');
  await b.waitChatCount(2);
  let msgs = await b.chat();
  expect(msgs.map(m => [m.name, m.text])).toEqual([['Alice', 'first, as Alice'], ['Alicia', 'second, as Alicia']]);

  // Both send while offline from each other: nothing is lost or overwritten, order is by send time.
  await a.stopSync(); await b.stopSync();
  await a.sendChat('a1'); await b.sendChat('b1'); await a.sendChat('a2'); await b.sendChat('b2');
  await a.startSync(); await b.startSync();
  await a.waitChatCount(6); await b.waitChatCount(6);
  const ta = (await a.chat()).map(m => m.text), tb = (await b.chat()).map(m => m.text);
  expect(ta).toEqual(tb);
  expect(ta.slice(2)).toEqual(['a1', 'b1', 'a2', 'b2']);

  // Renaming later does not rewrite history on either device, even after a reload.
  await b.setName('Robert');
  await b.page.reload();
  await b.waitFor(() => !!KEY && chatMsgs.length >= 6);
  msgs = await b.chat();
  expect(msgs.filter(m => m.text === 'b1')[0].name).toBe('Bob');
  expect(msgs.filter(m => m.text === 'first, as Alice')[0].name).toBe('Alice');

  // A chat record cannot be replaced: a forged "edit" with the same id and a newer time is refused.
  const first = msgs[0];
  await a.ev(async id => {
    const pack = await encJSON(KEY, { name: 'Mallory', dev: 'x', text: 'rewritten', at: 1 });
    await ingest([{ kind: 'chat', id, iv: pack.iv, data: pack.data, updatedAt: Date.now() + 1000, deleted: false }], null);
  }, first.id);
  await a.page.waitForTimeout(500);
  const after = (await a.chat()).find(m => m.id === first.id);
  expect(after).toMatchObject({ name: 'Alice', text: 'first, as Alice' });

  // The relays refuse the same forgery, so it cannot reach other devices through them either.
  const WebSocket = require('ws');
  const r = env.relays[0];
  const before = (await r.digest(env.room))['chat:' + first.id];
  await new Promise((res, rej) => {
    const ws = new WebSocket(r.url);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'join', room: env.room }));
      ws.send(JSON.stringify({ t: 'recs', recs: [{ kind: 'chat', id: first.id, iv: 'AAAA', data: 'AAAA', updatedAt: Date.now() + 5000, deleted: false }] }));
      setTimeout(() => { ws.close(); res(); }, 500);
    });
    ws.on('error', rej);
  });
  for (const x of env.relays) expect((await x.digest(env.room))['chat:' + first.id]).toEqual(before);
  await b.page.waitForTimeout(500);
  expect((await b.chat()).find(m => m.id === first.id)).toMatchObject({ name: 'Alice', text: 'first, as Alice' });
});

test('9. no name typed: a device names itself from the browser and can chat right away', async ({ browser }) => {
  const a = await env.device(browser, { name: '' });
  const b = await env.device(browser, { name: 'Bob' });
  await addRelays(a, b);

  const auto = await a.ev(() => deviceLabel());
  expect(auto).toBe('Linux PC');                        // headless Chromium on Linux
  expect(await a.ev(() => myName())).toBe(auto);

  await a.sendChat('hello without typing a name');      // used to stop at a name prompt
  await b.waitChatCount(1);
  expect((await b.chat()).map(m => [m.name, m.text])).toEqual([[auto, 'hello without typing a name']]);

  // A typed name wins; clearing it goes back to the automatic one.
  await a.setName('Wilson');
  expect(await a.ev(() => myName())).toBe('Wilson');
  await a.setName('');
  expect(await a.ev(() => myName())).toBe(auto);
});
