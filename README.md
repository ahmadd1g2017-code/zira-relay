# wa-relay — WhatsApp OTP relay (cloud-ready)

Sends OTP messages from the supermarket's WhatsApp number to customers.
Built with @whiskeysockets/baileys (WhatsApp Web protocol). Runs 24/7 on a cloud host.

## How to deploy on Suga (free, no card)

1. Push this folder to a GitHub repo you own.
2. On suga.app: **Add your first service → Service from GitHub →** choose your repo.
3. Set these env vars in the Suga dashboard:
   - `RELAY_TOKEN` = `zira-relay-2026`
   - `ADMIN_TOKEN` = a long random secret (protects /qr /pair /reset /status)
4. **Mount a persistent volume at `/app/auth_info`** (critical: keeps the WhatsApp
   session across redeploys so you only pair the number once).
5. Deploy. Open `<your-suga-url>/qr`.
6. On the supermarket phone: WhatsApp → Linked devices → Link a device →
   scan the QR **or** use "Link with phone number": enter `962796567279`,
   then type the 8-character pairing code shown on the page.
7. `GET /status` → `{ "connected": true, "phone": "962796567279" }` means it's live.

Then update the app: in `src/services/relay.js` set
`RELAY_BASE_URL = 'https://<your-suga-url>'` and rebuild the APK.

## Without a persistent volume
If the host can't mount a volume, the session resets on every redeploy and you
must re-pair the number each time. Prefer a host with volumes (Suga/Render/Railway).

## Endpoints
- `POST /send` header `x-relay-token` body `{to, text, channel?}` → sends WhatsApp msg
- `GET /qr`, `GET /pair?phone=...`, `GET /reset`, `GET /status` (admin, `ADMIN_TOKEN`)