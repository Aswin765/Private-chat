# The One

> The folder and project names (`PrivateChat.API`, `privatechat.client`) keep the original name so existing deployments (Render, Netlify) and stored data keep working.

A private, end-to-end encrypted chat app (WhatsApp-style) for a small group of approved Gmail accounts.

- **Backend:** ASP.NET Core 10 Web API + SignalR (`PrivateChat.API`)
- **Frontend:** React 19 + Vite, installable PWA (`privatechat.client`)
- **Storage:** chat history lives **on each phone** (IndexedDB). A free Neon Postgres database only holds
  users, public keys and encrypted items **waiting to be delivered**, which are deleted on delivery.
- **Hosting (free):** API on Render (Docker), frontend on Netlify.

## How the security works

| Layer | What protects you |
|---|---|
| Sign-in | Google Sign-In. The server verifies Google's signed ID token and only lets in emails on `Auth:AllowedEmails`. |
| Fingerprint / face | Optional sign-in with the phone's fingerprint, face (Face ID, Touch ID, Windows Hello) using WebAuthn passkeys. Set up once after a Google sign-in. The biometric check happens on the device; the server only stores a public key and verifies a signed one-time challenge. The allow-list still applies. |
| Sessions | 15-minute access tokens (JWT) + one-time refresh tokens (rotated on every use, stored hashed; reuse of an old one logs the account out everywhere). |
| Messages | End-to-end encrypted in the browser: ECDH P-256 → HKDF → AES-256-GCM. The private key is non-extractable and never leaves the phone. The server only sees ciphertext. |
| Files | Encrypted on the phone with a random AES-256 key that travels inside the encrypted message. Max 5 MB. Deleted from the server once downloaded. |
| Key changes | Keys are pinned on first contact. If a contact's key changes, you get a warning. You can compare a 60-digit **safety number** in contact info to rule out a man-in-the-middle. |
| Server | Rate limiting, CORS locked to your site, security headers, push endpoints restricted to real push services, undelivered data auto-deleted after 30 days. |
| Website | Strict Content-Security-Policy (generated at build time): scripts only from your site and Google Sign-In; network only to your API. |
| Notifications | Push notifications say only "New message from <name>". Never the content. |

**Limitations (be aware):**
- One active device per account (like classic WhatsApp). Signing in on a new phone creates a new key. Old history stays on the old phone.
- Clearing browser data / uninstalling the PWA deletes chat history on that phone.
- Keys are static per device (no "forward secrecy" like the Signal protocol).
- Render's free plan sleeps after 15 minutes idle; the first request then takes ~30–60 s. Messages typed meanwhile are queued and sent automatically.
- Fingerprint / face sign-in can't be forced to be biometric-only: if the biometric fails, the phone may offer its own PIN / password instead (that's how passkeys work on every platform).

---

## 1. Create a Google OAuth Client ID (free)

1. Go to <https://console.cloud.google.com/> → create a project (e.g. "The One").
2. **APIs & Services → OAuth consent screen**: choose *External*, fill in app name + your email, save.
   While the app is in *Testing* mode, add every friend's Gmail under **Test users** (or click *Publish app*.
   Only basic profile/email scopes are used, so no Google review is needed).
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Application type: **Web application**
   - **Authorized JavaScript origins:** `http://localhost:5173` and later your Netlify URL (e.g. `https://privatechat-xyz.netlify.app`)
   - No redirect URIs are needed.
4. Copy the **Client ID** (`xxxx.apps.googleusercontent.com`). It is not secret.

## 2. Create the free Neon database

1. Sign up at <https://neon.tech> (no credit card) → create a project (pick the region closest to your Render region).
2. Copy the connection string: `postgresql://user:password@ep-xxx.region.aws.neon.tech/neondb?sslmode=require`.
   **This one IS secret.**
3. Tables are created automatically when the API first starts.

## 3. Run locally

Requirements: .NET 10 SDK, Node 22+.

Edit `PrivateChat.API/appsettings.Development.json`:

```json
"Auth": {
  "GoogleClientId": "YOUR-ID.apps.googleusercontent.com",
  "AllowedEmails": "you@gmail.com, friend@gmail.com"
}
```

Without a `DATABASE_URL`, development uses a local SQLite file (`privatechat-dev.db`). To use Neon locally instead:

```powershell
cd PrivateChat.API
dotnet user-secrets init
dotnet user-secrets set "DATABASE_URL" "postgresql://...your neon url..."
```

Start both:

```powershell
# terminal 1
cd PrivateChat.API
dotnet run --launch-profile http          # http://localhost:5099

# terminal 2
cd privatechat.client
npm install
npm run dev                               # http://localhost:5173
```

To test two people on one PC, use a normal window and an incognito window (each signs in with a different approved Gmail).

## 4. Generate push-notification keys (once)

```powershell
cd PrivateChat.API
dotnet run -- generate-vapid
```

Keep the two printed values for Render (the private one is secret).

## 5. Deploy the API to Render (free)

1. Put this `PrivateChat` folder in its **own** GitHub repository (only this folder, nothing else from your user folder).
2. <https://render.com> → **New → Blueprint** → select the repo. `render.yaml` creates the service.
3. Fill in the environment variables when prompted:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Neon connection string |
| `Auth__GoogleClientId` | your Google Client ID |
| `Auth__AllowedEmails` | `you@gmail.com,friend@gmail.com,...` |
| `Cors__AllowedOrigins` | your Netlify URL (fill in after step 6, then redeploy) |
| `Jwt__Key` | auto-generated by Render |
| `Push__VapidPublicKey` / `Push__VapidPrivateKey` | from step 4 |
| `Push__Subject` | `mailto:you@gmail.com` |

4. After deploy, open `https://<your-service>.onrender.com/health` and it should show `{"status":"ok"}`.

To add or remove people later, just edit `Auth__AllowedEmails` on Render. Removed users are signed out at their next token refresh (≤ 15 min).

## 6. Deploy the frontend to Netlify (free)

1. <https://app.netlify.com> → **Add new site → Import from Git** → pick the same repo.
   `netlify.toml` already sets the base folder, build command and publish folder.
2. **Site configuration → Environment variables** → add `VITE_API_URL` = `https://<your-service>.onrender.com`
3. Deploy, then copy the site URL (e.g. `https://privatechat-xyz.netlify.app`) and:
   - add it to **Authorized JavaScript origins** in Google Cloud (step 1),
   - set it as `Cors__AllowedOrigins` on Render and redeploy the API.

## 7. Install on phones

- **Android (Chrome):** open the site → menu ⋮ → *Install app*.
- **iPhone (Safari, iOS 16.4+):** Share → *Add to Home Screen*, then open it from the Home Screen
  (required for notifications on iPhone).
- Then in the app: menu ⋮ → turn on **Notifications**.
- Optional: menu ⋮ → **Fingerprint & face sign-in → Set up**. Next time, sign in with a touch or a glance instead of Google.

**Fingerprint / face sign-in** works on the website address in `Cors__AllowedOrigins` (the first one is the passkey
domain). If the site later moves to another domain, set `Auth__PasskeyRpId` to the old domain or everyone sets it up
again. Existing databases get the new `Passkeys` table automatically on the next API start.

## 8. Audio/video calls and live location

Both work out of the box. Calls go phone-to-phone (WebRTC, encrypted with DTLS-SRTP); the call set-up is
end-to-end encrypted with the chat keys, so the server can't listen in. Location updates are end-to-end
encrypted and relayed live without being stored.

**Calls on mobile data – add a TURN relay (recommended).** Without one, calls may fail to connect when both
phones are on mobile networks (carrier NAT). A TURN relay only forwards already-encrypted audio/video.
Get free TURN credentials (e.g. metered.ca "Open Relay", or any TURN provider / your own coturn) and add on Render:

| Variable | Example |
|---|---|
| `Rtc__TurnUrls` | `turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:443?transport=tcp,turns:global.relay.metered.ca:443` |
| `Rtc__TurnUsername` | from your provider |
| `Rtc__TurnCredential` | from your provider (secret) |

**Limitations of a web app:**
- Live location only updates while The One is open on screen (phones pause GPS for background web apps).
- Incoming calls ring when the app is open; when it's closed you get an "Incoming call" notification
  (if notifications are on) and the call rings once you open the app (within ~45 s).
- Map images come from OpenStreetMap, which therefore sees which map area is being viewed (not who or why).

## 9. End-to-end tests

`tests/e2e` runs two people (Alice and Bob) in two browser sessions against a local API and the dev server:
messages, replies, reactions, edits, deletes, location requests, live location, voice/video calls, files,
voice notes, forwarding, search, wallpaper, contacts and fingerprint / face sign-in. Camera, microphone, GPS
and the fingerprint / face sensor (a virtual WebAuthn authenticator) are simulated.

```powershell
cd tests/e2e
npm install
npx playwright install chromium
npm test
```

The test API always uses a throw-away SQLite file in `tests/e2e/.tmp`. It never touches your real database,
even if `DATABASE_URL` is in your user-secrets.

## Project layout

```
PrivateChat.API/
  Program.cs                 startup: DB, JWT auth, CORS, rate limits, SignalR, security headers
  Hubs/ChatHub.cs            real-time relay (Send / Pending / Ack / Typing / presence)
  Endpoints/                 auth (Google or fingerprint / face passkey → JWT), users & public keys, encrypted attachments, push
  Services/                  token rotation, allow-list, push sender, cleanup job, presence
  Data/                      EF Core entities (Users, Envelopes, Attachments, RefreshTokens, PushSubscriptions, Passkeys)
  Dockerfile
privatechat.client/
  src/lib/crypto.js          end-to-end encryption (Web Crypto)
  src/lib/chat.js            chat engine: connection, outbox, receipts, files, key pinning
  src/lib/db.js              on-phone IndexedDB storage
  src/lib/api.js             REST + session/refresh handling
  src/lib/passkey.js         fingerprint / face sign-in (WebAuthn passkeys)
  src/components/            Login, ChatList, ChatView, ContactInfo, Menu
  public/sw.js               service worker (offline shell + push notifications)
render.yaml                  Render blueprint
netlify.toml                 Netlify build config
```
