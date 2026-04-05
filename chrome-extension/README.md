# ERP Connector — Chrome extension (MV3)

Coefficient-style surface: **after you install this extension**, open **any** Google Sheet and use the side panel to run **adaptive AI** queries against your existing **`erp-api`** and write results into the **current spreadsheet** via the **Google Sheets API**.

## What it does (v0.1)

- Injects a **slide-out panel** on `https://docs.google.com/spreadsheets/d/...`
- **Toolbar button** (puzzle piece → pin “ERP Connector”) toggles the panel; or click the extension icon
- **POST** `/api/query/adaptive` with optional `X-API-Key` (same as Apps Script)
- Writes rows to a **target sheet** you name (tab must already exist)
- Optional **totals row** (same rules as the bound script)

It does **not** yet: dataset-only loads, Explorer schema UI, per-sheet “refresh link” persistence (that remains in Apps Script), or parsing “put on Sheet3” from question text alone.

## Install (developer / unpacked)

1. Open Chrome → `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select this `chrome-extension` folder
3. Copy the **Extension ID** (32-char string) — you need it for OAuth below

## If you see: `Service worker registration failed. Status code: 2`

This often happens when **`oauth2` in `manifest.json` uses a Desktop / “installed” OAuth client**. Chrome then fails to start the extension service worker.

**Fix:** The default `manifest.json` in this repo has **no `oauth2` block** so the extension can load. After it loads:

1. In [Google Cloud Console](https://console.cloud.google.com/) → **Credentials** → **Create OAuth client ID** → type **Chrome extension** (not Desktop).
2. Paste your extension ID from `chrome://extensions`.
3. Copy the new **Client ID** and edit **`oauth2.snippet.json`** (replace `client_id`), then **merge** the `oauth2` object into `manifest.json` (same level as `"name"`, `"version"`, …).
4. **Reload** the extension.

Until `oauth2` is added correctly, **Run** may fail at Google sign-in — but the API call to your ERP server can still work if you only need to test (Sheets write needs a valid token).

**Do not commit** downloaded `client_secret_*.json` files — they are in `.gitignore`.

## Configure API URL

1. Right-click the extension icon → **Options** (or ⚙ in the panel)
2. Set **API base URL** (HTTPS, no trailing slash), e.g. your Render URL
3. If the server uses `API_KEY`, paste the same secret as **API key**

## Usage

1. Open any spreadsheet where you can **edit**
2. Create or select a **tab** name you will write to (e.g. `Sheet2`)
3. Open the panel → set **Target sheet** → **Question** → **Run**
4. On first run, approve Google OAuth if prompted

## Permissions

- **`<all_urls>`** — call your ERP API on whatever host you set in Options (Chrome’s supported pattern; `https://*/*` can break service worker registration). Narrow before publishing to the Chrome Web Store if possible.
- **`tabs`** — used so the service worker can open/toggle the panel via `chrome.tabs.sendMessage`.
- **`https://sheets.googleapis.com/*`** — write values
- **`https://docs.google.com/*`** — content script injection

## Security notes

- **API key** in `chrome.storage.sync` is visible to anyone who can use your browser profile; prefer OAuth-only API access on the server later if needed.
- Use **HTTPS** only for `API base URL`.

## Troubleshooting

| Issue | What to check |
|--------|----------------|
| OAuth error | Client ID in `manifest.json`, extension ID matches Cloud Console, Sheets API enabled |
| `403` / `API key` | Options → API key matches server `API_KEY` |
| `400` on Sheets | Target **sheet name** exists exactly (case-sensitive) |
| CORS / network | Requests go from the **service worker**, not the page — CORS to your API should not apply; check URL and key |
