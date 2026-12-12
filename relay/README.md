# MavPad relay

A small store-and-forward server for MavPad. Run one on each Umbrel. It keeps the
**encrypted** notes, chat, calendar and export history for every sync code, so a
device that was offline gets what it missed. It cannot read anything: records are
AES-256-GCM ciphertext made on the device, and the sync code never reaches the relay.
It does see record ids, kinds (note/chat/event…), timestamps and sizes.

- Clients write to **every** relay they know, and the relays copy to each other
  (`PEERS`). If one Umbrel is down, the other keeps serving. When it comes back, the
  other relay and the devices fill it in.
- Data lives in `./data/<room>/`, one file per record (ciphertext only).
- Conflict rule: newest write wins; on a tie a delete wins.

## Quick start on a Windows laptop

1. Install Node.js (LTS) from nodejs.org and Tailscale from tailscale.com, and sign in to Tailscale.
2. Download this repository (green **Code** button → **Download ZIP**) and extract it.
3. Open the `relay` folder and double-click **`start-relay-windows.cmd`**. It installs the relay on
   first run, publishes it with Tailscale Funnel (a public HTTPS address, so devices that are not on
   your tailnet can reach it too), and prints the address to add in MavPad.

Keep the window open; closing it stops the relay. The relay only stores ciphertext.

## Run it on two Umbrels (main + backup)

Install the **Tailscale** app on each Umbrel and sign in. In the Tailscale admin console
(DNS page), turn on MagicDNS and HTTPS certificates once. Then open the Umbrel terminal
(Settings > Advanced settings > Terminal > umbrelOS).

On the **main** Umbrel:

```bash
curl -fsSL https://raw.githubusercontent.com/wilsonsamiano/secure-notepad/main/relay/install-umbrel.sh | RELAY_NAME=main PUBLIC=no bash
```

It prints this relay's address, for example `umbrel.your-tailnet.ts.net`. On the **backup**
Umbrel, run the same command with that address as its peer:

```bash
curl -fsSL https://raw.githubusercontent.com/wilsonsamiano/secure-notepad/main/relay/install-umbrel.sh | RELAY_NAME=backup PEERS=umbrel.your-tailnet.ts.net PUBLIC=no bash
```

One link is enough: the backup dials the main relay, copies in both directions, and keeps
redialling when either side restarts. `PUBLIC=no` keeps the relays on your tailnet
(Tailscale Serve); leave it out to publish them with Tailscale Funnel instead. Re-running
the command updates the relay and keeps its data and saved settings. Check either relay
with `https://<its address>/`: `peers` should be 1 on both.

To do it by hand instead: copy this folder over, write a `.env` with `RELAY_NAME` and `PEERS`,
run `sudo docker compose up -d --build`, then `tailscale serve --bg 8787` inside the Tailscale
app's container (`sudo docker ps | grep -i tailscale`). If `PEERS` is a `*.ts.net` name, add it
under `extra_hosts` with its `100.x` address, because the container cannot use MagicDNS.

## Add it in MavPad

Settings → **Relays** → enter `umbrel-1.<your-tailnet>.ts.net` → **Add relay**, then the
second one. The first one added becomes the main relay and the second a backup. The list
syncs to every device on the same sync code. Devices must be on the tailnet (Tailscale app
on the phone) to reach the relays. Chrome may ask to allow access to devices on your local
network the first time. Allow it.

## Public relays (browser-only sync)

MavPad has the two Umbrel relays built in, so a phone or laptop needs only the sync
code. For that to work without the Tailscale app, the relays are published with
**Tailscale Funnel** (`PUBLIC=yes`, the installer's default). Funnel exposes only the
relay's port, not the Umbrel dashboard. A public relay:

- links to other relays only over the tailnet and only with the shared `PEER_SECRET`
  (the installer makes one; give the other relay the same value)
- stores at most `MAX_TOTAL_GB` (20) in all, `MAX_ROOMS` (500) sync codes, and
  `NEW_ROOMS_PER_HOUR` (20) new sync codes, so strangers cannot fill the disk



| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8787 | listen port |
| `RELAY_NAME` | hostname | shown in logs and status |
| `PEERS` | (none) | comma-separated `wss://` URLs of the other relay(s); one side is enough |
| `PEER_SECRET` | (none) | if set, other relays must send the same secret to copy rooms. Set the same value on both. |
| `DATA_DIR` | `./data` | where ciphertext is stored |

Limits: 16 MB per record (a note with pictures), 1 GB per sync code.
