#!/usr/bin/env bash
# MavPad relay installer for umbrelOS (or any Linux box with Docker).
# Run in the Umbrel terminal (Settings > Advanced settings > Terminal > umbrelOS):
#   curl -fsSL https://raw.githubusercontent.com/wilsonsamiano/secure-notepad/main/relay/install-umbrel.sh | bash
# Options (put right before "bash"):
#   RELAY_NAME=umbrel-2                       name shown in the relay's status
#   PEERS=other-umbrel.your-tailnet.ts.net    the other relay (one link is enough; set it on the backup)
#   PUBLIC=no                                 tailnet only (Tailscale Serve) instead of public (Funnel)
#   PEER_SECRET=...                           same value on both relays (made for you when public)
# Re-running it updates the relay and keeps its stored data. Options given on a
# re-run replace the saved ones; options left out keep their saved values.
set -euo pipefail
BRANCH="${MAVPAD_BRANCH:-main}"
DIR="${MAVPAD_DIR:-$HOME/mavpad-relay}"
say(){ printf '\n== %s\n' "$*"; }

say "Looking for Tailscale"
TSC=$(sudo docker ps --format '{{.Names}}' | grep -i tailscale | head -1 || true)
if [ -n "$TSC" ]; then ts(){ sudo docker exec "$TSC" tailscale "$@"; }
elif command -v tailscale >/dev/null 2>&1; then ts(){ sudo tailscale "$@"; }
else
  echo "Tailscale is not installed. Install the Tailscale app from the Umbrel App Store,"
  echo "open it and sign in, then run this command again."
  exit 1
fi
if ! ts status >/dev/null 2>&1; then
  echo "Tailscale is installed but not signed in. Open the Tailscale app on this Umbrel,"
  echo "sign in, then run this command again."
  exit 1
fi

say "Downloading the MavPad relay ($BRANCH) into $DIR"
mkdir -p "$DIR"
tmp=$(mktemp -d)
curl -fsSL "https://github.com/wilsonsamiano/secure-notepad/archive/refs/heads/$BRANCH.tar.gz" | tar xz -C "$tmp"
src=$(echo "$tmp"/secure-notepad-*/relay)
cp "$src"/server.js "$src"/package.json "$src"/Dockerfile "$src"/docker-compose.yml "$DIR"/
rm -rf "$tmp"
cd "$DIR"
mkdir -p data

# Settings: saved .env values, replaced by any option given on this run.
get(){ [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1 || true; }
NAME="${RELAY_NAME-$(get RELAY_NAME)}"; NAME="${NAME:-umbrel-1}"
PEERS="${PEERS-$(get PEERS)}"
PEER_SECRET="${PEER_SECRET-$(get PEER_SECRET)}"
PUBLIC="${PUBLIC-$(get PUBLIC)}"; PUBLIC="${PUBLIC:-yes}"
# Accept bare names (umbrel.tailnet.ts.net) as well as wss:// URLs.
norm=""
for p in ${PEERS//,/ }; do
  p="${p%/}"; case "$p" in ws://*|wss://*) ;; https://*) p="wss://${p#https://}";; *) p="wss://$p";; esac
  norm="${norm:+$norm,}$p"
done
PEERS="$norm"
# A public relay only links to other relays that know the shared secret.
NEWSECRET=no
if [ "$PUBLIC" != "no" ] && [ -z "$PEER_SECRET" ]; then
  PEER_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'); NEWSECRET=yes
fi
printf 'RELAY_NAME=%s\nPEERS=%s\nPEER_SECRET=%s\nPUBLIC=%s\n' "$NAME" "$PEERS" "$PEER_SECRET" "$PUBLIC" > .env
MODE=funnel; [ "$PUBLIC" = "no" ] && MODE=serve

# The relay container cannot use Tailscale's MagicDNS, so give it the
# tailnet address of each *.ts.net peer directly (TLS still checks the name).
rm -f docker-compose.override.yml
hosts=""
for p in ${PEERS//,/ }; do
  h="${p#*://}"; h="${h%%/*}"; h="${h%%:*}"
  case "$h" in *.ts.net) ;; *) continue;; esac
  ip=$(ts ip -4 "$h" 2>/dev/null | head -1 || true)
  [ -n "$ip" ] || ip=$(ts ip -4 "${h%%.*}" 2>/dev/null | head -1 || true)
  if [ -n "$ip" ]; then hosts="$hosts      - \"$h:$ip\"\n"
  else echo "Warning: Tailscale does not know $h yet; the link to it may not connect."; fi
done
if [ -n "$hosts" ]; then
  printf 'services:\n  mavpad-relay:\n    extra_hosts:\n%b' "$hosts" > docker-compose.override.yml
fi

say "Building and starting the relay (asks for your Umbrel password)"
sudo docker compose up -d --build --force-recreate

for i in $(seq 1 30); do
  if curl -fs http://127.0.0.1:8787/ | grep -q mavpad-relay; then break; fi
  sleep 1
done
curl -fs http://127.0.0.1:8787/ | grep -q mavpad-relay || { echo "The relay did not start. Logs:"; sudo docker logs --tail 30 mavpad-relay; exit 1; }
echo "Relay \"$NAME\" is running on this Umbrel (port 8787, local only). It restarts by itself after a reboot."
[ -n "$PEERS" ] && echo "It links to: $PEERS"

say "Publishing it with Tailscale ($MODE)"
echo "If a login.tailscale.com link appears, open it and approve, then wait here."
if [ "$MODE" = funnel ]; then
  ts serve --https=443 off >/dev/null 2>&1 || true
  ts funnel --bg 8787
else
  ts funnel --https=443 off >/dev/null 2>&1 || true
  ts serve --bg 8787
fi
HOST=$(ts status --json 2>/dev/null | grep -o '"DNSName": *"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)"$/\1/; s/\.$//')

say "Checking the address"
ok=no
if [ -n "$HOST" ] && curl -fs -m 15 "https://$HOST/" | grep -q mavpad-relay; then ok=yes; fi
echo
echo "================================================================"
if [ -n "$HOST" ]; then
  echo " This relay's address (add it in MavPad: Settings > Relays > Add relay):"
  echo
  echo "     $HOST"
  echo
  [ "$ok" = yes ] && echo " Checked: the relay answers at https://$HOST/" \
                  || echo " Could not check it from here yet; try opening https://$HOST/ in a browser."
else
  echo " Tailscale did not report this machine's name. Open the Tailscale app on"
  echo " the Umbrel to see it (something like umbrel.your-tailnet.ts.net)."
fi
[ "$MODE" = funnel ] && echo " The address is public (Tailscale Funnel); the relay only holds ciphertext." \
                     || echo " The address works only on your Tailscale network."
if [ "$NEWSECRET" = yes ]; then
  echo
  echo " Relay link secret (made now). Give the OTHER relay the same one, by adding"
  echo " PEER_SECRET=$PEER_SECRET right before \"bash\" when you install it there."
fi
echo "================================================================"
