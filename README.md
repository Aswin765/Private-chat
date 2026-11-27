# PrivateChat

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

---

## 1. Create a Google OAuth Client ID (free)

1. Go to <https://console.cloud.google.com/> → create a project (e.g. "PrivateChat").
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

## Project layout

```
PrivateChat.API/
  Program.cs                 startup: DB, JWT auth, CORS, rate limits, SignalR, security headers
  Hubs/ChatHub.cs            real-time relay (Send / Pending / Ack / Typing / presence)
  Endpoints/                 auth (Google → JWT), users & public keys, encrypted attachments, push
  Services/                  token rotation, allow-list, push sender, cleanup job, presence
  Data/                      EF Core entities (Users, Envelopes, Attachments, RefreshTokens, PushSubscriptions)
  Dockerfile
privatechat.client/
  src/lib/crypto.js          end-to-end encryption (Web Crypto)
  src/lib/chat.js            chat engine: connection, outbox, receipts, files, key pinning
  src/lib/db.js              on-phone IndexedDB storage
  src/lib/api.js             REST + session/refresh handling
  src/components/            Login, ChatList, ChatView, ContactInfo, Menu
  public/sw.js               service worker (offline shell + push notifications)
render.yaml                  Render blueprint
netlify.toml                 Netlify build config
```
