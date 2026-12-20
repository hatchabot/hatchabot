# Deploying Hatchabot on a single GCE VM

This is the **single-host** deployment: one Compute Engine VM runs the control
plane *and* every agent container (the `local-docker` provider), the same shape
that runs on a local box today. It's right for a **personal or small
single-tenant** deployment. It is **not** the multi-tenant fleet — there's no
`gce` fleet provider yet, so one VM = all your agents, no horizontal scale or
HA. Plan backups (below) accordingly.

Set these expectations first:
- **AI credentials → API keys** (or a Max **setup-token**). A *machine-login*
  subscription is gated to local hosts; a `claude setup-token` subscription can
  run on a runner, but on a rented VM that's a personal-use gray area. The clean
  cloud path is an Anthropic (or Google) **API key**. See `docs/ai-profiles.md`.
- **No GPU → no local models.** Use a GPU instance only if you actually want the
  Ollama path; otherwise a small general VM is fine.
- **TLS is mandatory once it's reachable.** The app serves plaintext by default;
  don't expose it without TLS in front (step 5).

Throughout, replace `<PROJECT>`, `<ZONE>` (e.g. `us-central1-a`), and
`hatchabot.example.com` with your own.

---

## 1. Create the VM and a persistent data disk

The data disk is separate from the boot disk so you can snapshot it, and reattach
it to a replacement VM if the instance dies.

```bash
gcloud config set project <PROJECT>

# A dedicated persistent disk for ALL durable state (DB + docker volumes).
gcloud compute disks create hatchabot-data --zone <ZONE> --size 50GB --type pd-ssd

# The VM. e2-standard-2 (2 vCPU / 8 GB) comfortably runs a handful of agents.
gcloud compute instances create hatchabot \
  --zone <ZONE> \
  --machine-type e2-standard-2 \
  --image-family debian-12 --image-project debian-cloud \
  --boot-disk-size 20GB \
  --disk name=hatchabot-data,device-name=hatchabot-data,mode=rw,auto-delete=no \
  --tags hatchabot

gcloud compute ssh hatchabot --zone <ZONE>
```

Everything below runs **on the VM** unless noted.

---

## 2. Mount the data disk

```bash
# First time only: format the blank disk (skip if reusing an existing one).
sudo mkfs.ext4 -m 0 -F -E lazy_itable_init=0,lazy_journal_init=0,discard \
  /dev/disk/by-id/google-hatchabot-data

sudo mkdir -p /mnt/data
echo '/dev/disk/by-id/google-hatchabot-data /mnt/data ext4 discard,defaults,nofail 0 2' \
  | sudo tee -a /etc/fstab
sudo mount -a
sudo chown "$USER" /mnt/data
```

---

## 3. Put Docker's data on the data disk

Docker reads `/etc/docker/daemon.json` when it first starts, so write it before
Docker is installed (step 4): its images and volumes then live on the
persistent disk, covered by its snapshots.

```bash
sudo mkdir -p /etc/docker /mnt/data/docker
echo '{ "data-root": "/mnt/data/docker" }' | sudo tee /etc/docker/daemon.json
```

---

## 4. Install Hatchabot (and Docker)

The Hatchabot installer installs Docker as well, so there is nothing else to
set up first. Run it as your own user (not root), with the install directory on
the data disk:

```bash
curl -fsSL https://hatchabot.com/install.sh | HATCHABOT_DIR=/mnt/data/hatchabot bash
```

What it does:
- **Docker:** it offers to install Docker Engine with Docker's own install
  script, taken at one fixed commit and run only when its checksum matches the
  one the installer carries (never whatever `get.docker.com` serves that day).
  It adds you to the `docker` group; no log-out is needed.
- **Hatchabot:** on Debian 12 it downloads the release's prebuilt bundle, with
  its own Node inside, so Node, git and a compiler are not needed
  (`docs/install-bundle.md`).
- **Setup:** `scripts/setup-host.sh` writes `.env` (a random
  `HATCHABOT_SECRET_KEY`, and how people sign in: an account each, or one shared
  password), fetches the agent runtime image, installs the systemd user service
  and the nightly backup timer, and links the `hatchabot` command.

Then append the server-specific settings to the `.env` it created (systemd reads
this file, and the last line for a name wins; values with special characters
use single quotes), and restart the service:

```bash
cd /mnt/data/hatchabot
cat >> .env <<'EOF'
HATCHABOT_BIND=127.0.0.1
HATCHABOT_PUBLIC_URL=https://hatchabot.example.com
HATCHABOT_BACKUP_DIR=/mnt/data/hatchabot-backups
# Optional lower limit than the default of 10 live agents per member:
# HATCHABOT_MAX_AGENTS_PER_ACCOUNT=5
EOF
systemctl --user restart hatchabot
```

The database stays where the installer put it, `data/hatchabot.sqlite` in the
install directory, which is already on the data disk.

`HATCHABOT_BIND=127.0.0.1` keeps the app private so **only the TLS proxy**
(step 5) reaches it. (Skip this line if you use native TLS instead.)

---

## 5. TLS — pick one

**Option A — Caddy reverse proxy (recommended: automatic Let's Encrypt certs).**
Point `hatchabot.example.com`'s DNS A record at the VM's external IP first.

```bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | sudo gpg --dearmor -o /usr/share/keyrings/caddy.gpg
echo "deb [signed-by=/usr/share/keyrings/caddy.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" \
  | sudo tee /etc/apt/sources.list.d/caddy.list
sudo apt-get update && sudo apt-get install -y caddy

# One line does TLS + reverse-proxy to the app's listener for a proxy, on loopback:
echo 'hatchabot.example.com { reverse_proxy 127.0.0.1:8094 }' | sudo tee /etc/caddy/Caddyfile
sudo systemctl restart caddy
```

Caddy obtains and auto-renews the certificate. Keep `HATCHABOT_BIND=127.0.0.1`.
Port 8094 (`HATCHABOT_PROXY_PORT`) is the one port where Hatchabot reads the
visitor's address from `X-Forwarded-For` (the last value, which Caddy
appends), so each visitor has their own sign-in limit; pointed at 8080,
every visitor shares one. Hatchabot notices a proxy of another user still
pointed at 8080: the log says so once a start, and Alerts (the Hatchabot
agent's tile, or with no Hatchabot agent the machine line at the foot of the
home screen) while it was seen in the last hour.

**Option B — native TLS (no proxy; you manage the cert).** Put PEM files on the
data disk and point the app at them; set `HATCHABOT_BIND=0.0.0.0` and open the
app's port in the firewall. Renewal is on you (e.g. a certbot deploy hook).

```bash
cat >> .env <<'EOF'
HATCHABOT_BIND=0.0.0.0
HATCHABOT_TLS_CERT=/mnt/data/tls/fullchain.pem
HATCHABOT_TLS_KEY=/mnt/data/tls/privkey.pem
EOF
```

---

## 6. Firewall — expose only what's needed

GCP default-denies inbound, so you only open the TLS port. This is also what
keeps the raw app port (8080) and the per-agent gateway debug ports (19100+)
unreachable from the internet.

```bash
# From your workstation (not the VM):
gcloud compute firewall-rules create hatchabot-https \
  --allow tcp:443 --target-tags hatchabot --source-ranges 0.0.0.0/0
```

For native TLS on a non-443 port, open that port instead. Never open 8080 or the
gateway range publicly.

---

## 7. AI credentials and bots

- In the web app (⚙ Settings → AI sources) add an **API-key** source — the
  supported cloud path. Different agents can run different models from it
  (`docs/ai-profiles.md`).
- Telegram bots poll **outbound**, so nothing extra is needed for them to work;
  pairing and membership behave exactly as on a local host.

---

## 8. Durability — snapshots, off-box backups, and the key

Three layers, in order of importance:

```bash
# a) Daily snapshots of the whole data disk (fast full restore).
gcloud compute resource-policies create snapshot-schedule hatchabot-daily \
  --region <REGION> --max-retention-days 14 \
  --daily-schedule --start-time 09:00
gcloud compute disks add-resource-policies hatchabot-data \
  --zone <ZONE> --resource-policies hatchabot-daily

# b) Off-box tarballs to GCS. The bundled backup unit already tars the DB +
#    every volume into HATCHABOT_BACKUP_DIR nightly (03:30); sync that to GCS.
gsutil mb -l <REGION> gs://<PROJECT>-hatchabot-backups
# add a cron/systemd line:  gsutil -m rsync -r /mnt/data/hatchabot-backups gs://<PROJECT>-hatchabot-backups
```

```bash
# c) The secret key — stored SEPARATELY, or a disk backup restores to nothing.
#    HATCHABOT_SECRET_KEY decrypts the AI credentials in the DB.
grep HATCHABOT_SECRET_KEY /mnt/data/hatchabot/.env \
  | cut -d= -f2 \
  | gcloud secrets create hatchabot-secret-key --data-file=- --project <PROJECT>
```

To restore on a fresh VM: recreate the disk from a snapshot (or unpack the GCS
tarballs per the header of `scripts/backup-volumes.sh`), put the **same**
`HATCHABOT_SECRET_KEY` back in `.env`, and start the service. Test this with
`scripts/restore-drill.sh` before you rely on it — an unverified backup isn't one.

---

## 9. Start it and survive reboots

```bash
# The installer enabled the service and the backup timer, and turned on
# lingering so they start at boot without a login. To check, or to turn
# lingering on where the installer could not:
sudo loginctl enable-linger "$USER"
systemctl --user enable --now hatchabot
systemctl --user enable --now hatchabot-backup.timer
systemctl --user status hatchabot --no-pager
```

Open `https://hatchabot.example.com` and create an agent. With an account for
each person (the installer's default), the first account needs the setup code
the server prints when it starts (`journalctl --user -u hatchabot | grep -i
"setup code"`), and that account becomes the owner; with one shared password,
enter the one you chose.

---

## Multi-user (optional)

For separate accounts rather than one shared password, switch to **identity
mode** (GCP Identity Platform): set `HATCHABOT_GCP_PROJECT`,
`HATCHABOT_GOOGLE_CLIENT_ID`, and `HATCHABOT_IDENTITY_API_KEY` in `.env`
(`docs/identity.md`). Compute is still one VM; identity only changes who can log
in and how agents are scoped.

---

## Hardening checklist

- [ ] TLS in front (Caddy) **or** native TLS — never plaintext on a public IP.
- [ ] Firewall opens **only** 443; 8080 and gateway ports stay internal.
- [ ] `.env` is `chmod 600`; `HATCHABOT_SECRET_KEY` also in Secret Manager.
- [ ] Data disk on a snapshot schedule **and** tarballs syncing to GCS.
- [ ] `restore-drill.sh` run at least once — restore actually works.
- [ ] AI source is an **API key**, not a subscription.
- [ ] OS auto-updates on (`unattended-upgrades`); rebuild the runtime image on
      OpenClaw bumps (`scripts/build-runtime-image.sh`).
```
