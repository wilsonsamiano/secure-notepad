# MavPad sync test matrix

Automated tests for sync. Each test starts its own local relays (`relay/server.js`),
a local PeerJS server for the device mesh, and several browser devices (separate
Chromium contexts, each with its own IndexedDB). Nothing leaves the machine.

| Test | What it checks |
|---|---|
| 1 | Both relays up: notes and chat reach the other device and both relays; relays hold no plaintext |
| 2 | Main relay down: the backup serves, and the main catches up when it returns |
| 2b | Relays copy to each other: a note only one relay saw reaches the other |
| 3 | Both relays down: one device becomes the temporary relay (hub); an offline device's changes queue and go out later; relays catch up when back |
| 3b | A device that was offline (and reloaded) gets what it missed from a relay, and sends what it wrote |
| 4 | Role changes: swap main/backup relays, a new device takes main after pulling a full copy, only one main, the main device wins the hub |
| 5 | Conflicts: newest write wins on devices and relays; a later delete wins; a delete wins a tie |
| 6 | Chat is append-only: names stay as sent after a rename, offline messages from two devices all arrive in order, and a forged edit is refused by devices and relays |
| 7 | Built-in relays: two devices that never add a relay sync with only the sync code, including one that was offline |
| 8 | Public relays (`PUBLIC=yes`, behind Tailscale Funnel): devices sync, relay links need the secret and are refused through Funnel, new sync codes are capped |
| 9 | No name typed: a device names itself from the browser (e.g. "iPhone", "Windows PC") and can chat at once; a typed name wins, clearing it goes back to automatic |

## Run

```bash
cd tests
npm install
npx playwright install chromium   # first time only
npm test
```

Admin rights are tested in `admins.spec.js` (test 10): once a device is owner, only the owner and the admins it picks can change relays and relay roles; forged or unsigned changes from other devices are ignored by every device; only the owner adds and removes admins; a device that joins later learns the owner.

CI runs the same thing on every push and pull request (`.github/workflows/sync-tests.yml`).
