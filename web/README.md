# AuthBoy web

A local web interface for the console's save file. It opens the `.srm` your handheld uses,
shows the same accounts and codes, and saves changes back into it in the console's format.
Copy the file to and from the handheld however you like (sync tool, SD card, ...).

- Codes with a countdown; click a code to copy it
- Add, rename, change key, delete, move (custom order), sort A-Z / Z-A / Custom
- Show secret: after re-entering the password, the account's `otpauth://` QR Code and Base32 key
- The theme, clock settings and password stay as the console set them (change those on the console)

## Requirements

Node.js 24.7 or newer. Nothing else: no `npm install`, no build step.

## Setup

```sh
cd web
cp .env.example .env      # then edit SRM_PATH
npm start
```

Open <http://localhost:8787>. `.env`:

| Setting | Meaning |
|---|---|
| `SRM_PATH` | The `.srm` file (gpSP's 128 KB file, or a 32 KB `.sav`). Absolute, `~/...`, or relative to `web/`. |
| `PORT` | Port on `localhost` (default 8787). |
| `EXTERNAL_ORIGIN` | Optional external browser origin for a reverse proxy, including scheme and port. |
| `LOCK_MINUTES` | Forget the key after this many minutes without activity in the page (default 5). |

The file must already contain an AuthBoy save: do the first-time setup (password) on the console.

### Tailscale Serve

For an app listening on port 4001 behind Tailscale Serve's HTTPS port 4441, set:

```dotenv
PORT=4001
EXTERNAL_ORIGIN=https://your-server.your-tailnet.ts.net:4441
```

Use the exact hostname from your browser's URL, then restart the app with `npm start`.
Keep Tailscale Serve forwarding to `http://127.0.0.1:4001`. The external origin has no path,
query or fragment. The proxy must preserve the browser's `Host` and `Origin` headers.
Local access remains available. HTTPS sessions use a `Secure` cookie.

## Syncing with the handheld

The `.srm` holds the whole encrypted save, so whichever copy is newer replaces the other one:
there's no merging.

- **Close the game on the handheld before copying a file to it.** RetroArch keeps the save in
  memory and writes it on exit (and every few seconds with SaveRAM autosave), which would
  replace the copied file.
- After changing accounts on the handheld, close the game before copying the file back, so the
  changes are in it.
- Don't edit on both sides between two syncs; the second copy wins.
- Save states contain the save memory: loading one (or RetroArch's auto-load state) brings back
  the accounts as they were then. Leave auto-load state off.

The server notices when the file changes on disk (e.g. a sync brought in the handheld's version)
and shows the new accounts. It refuses to save over a file that changed since it last read it,
so a page left open can't overwrite a newer synced file.
If the accounts change while an account dialog is open, the dialog closes and asks you to
select the account again, so its action can't apply to a different account.

## What happens to the file

- Only the first 32 KB (AuthBoy's save memory) change. The rest of gpSP's 128 KB file is kept
  byte for byte, so the size never changes.
- Like the console, each save goes to the other of the two save slots, so the previous save
  stays intact if something goes wrong.
- The file is written to a temporary file first, which then replaces the `.srm`. The previous
  version is kept next to it as `.srm.bak` (encrypted, like the `.srm`).
- Saves with no password (from early builds) are refused and never changed.

## Security

- The server listens on `127.0.0.1` only, accepts local host names and the explicitly configured
  external origin, refuses cross-site requests, and keeps the unlocked session in an `HttpOnly`, `SameSite=Strict`
  cookie. Nothing is loaded from other sites.
- While unlocked, the key and the accounts are in the server's memory; locking (the Lock button,
  or `LOCK_MINUTES` of inactivity) forgets them. JavaScript can't guarantee that memory is wiped,
  so the protection is weaker than on the console. The password and accounts are never written
  anywhere unencrypted.
- Anyone who can read the `.srm` (or the `.bak`) can try passwords offline, as with the console's
  save. Use a long, random password.

## How it works

The server re-implements the console's save code (`src/account_store.cpp`, `src/vault.cpp`,
`src/totp.cpp`) on Node's built-in crypto: Argon2id for the key, XChaCha20-Poly1305 for the
accounts (HChaCha20 + ChaCha20-Poly1305), HMAC-SHA-1 for the codes. Node runs the TypeScript
directly (type stripping); the browser scripts are served the same way.

| Path | Contents |
|---|---|
| `server/save_format.ts` | The save format: both slots, version 3 / 4, clock record, display order |
| `server/crypto.ts` | Argon2id and XChaCha20-Poly1305 as in `vault.cpp` |
| `server/totp.ts` | TOTP, Base32 and the console's key checks |
| `server/store.ts` | The `.srm` file, unlocking, changes, safe writes |
| `server/app.ts`, `server/main.ts` | HTTP routes and request checks; start-up |
| `public/` | The page; `qr.ts` is a port of the console's QR Code generator |

## Tests

```sh
npm test
```

The crypto and TOTP code is checked against the same official vectors as the console's host tests
(RFC 9106, draft-irtf-cfrg-xchacha, RFC 4226, RFC 6238, RFC 4648). The save format is checked
field by field at the console's struct offsets, plus round trips, torn slots, version 3 upgrades
and rejected unencrypted saves.
