# Tor Resume Downloader

![Tor Resume Downloader screenshot](./ScreenShot.jpg)

A local web download manager for Tor Browser. On startup it can register a temporary `.onion` UI with Tor Browser, open that UI from Tor Browser, route remote downloads through Tor SOCKS, and save files into the local `downloads/` directory. Downloads are handled by the Node backend instead of the browser, so pause/resume can use `.part` files and task metadata.

## Project Intent

The goal of this project is to download large files through Tor without installing browser extensions or download-manager plugins. Tor Browser intentionally keeps extension usage restrictive for privacy and fingerprinting reasons, but large token-limited downloads often need resumable and multi-threaded transfer. This app provides a local backend-controlled downloader with a Tor-accessible UI, so files can be downloaded with HTTP Range resume, segmented workers, retry handling, and local metadata while keeping Tor Browser itself plugin-free.

It is designed for long-running downloads that you may want to monitor away from the desktop: the temporary onion UI can be opened from a phone through Tor Browser to check progress, and macOS iMessage notifications can push start/progress/completion/failure updates to your phone. Because the downloader does not require installing any browser plugin, it also avoids adding extension fingerprints to Tor Browser while still providing download-manager features such as multi-threading and auto retry.

## Features

- Supports `http://`, `https://`, and `.onion` URLs.
- Defaults to Tor Browser SOCKS: `socks5h://127.0.0.1:9150`.
- Defaults to Tor Browser control port: `127.0.0.1:9151`, used to create a temporary onion UI for the current run.
- Uses HTTP `Range` to resume from existing bytes. If the remote server supports `206 Partial Content` and the file size is known, downloads use segmented mode with 4 workers by default. Existing sequential `.part` progress is preserved when switching to segmented mode.
- Supports multi-threaded segmented downloads for large, time-limited files.
- Provides a temporary onion UI that can be opened from Tor Browser on another device, including a phone, to check download progress.
- Keeps Tor Browser plugin-free, reducing extension-related fingerprinting and avoiding download-manager add-ons.
- Saves task metadata automatically, so unfinished downloads can continue after restart.
- Keeps completed history in `.tor-download-history.json` while removing per-file resume metadata by default.
- Optional auto retry for transient Tor/network errors.
- Optional macOS iMessage progress notifications for start, progress, completion, and failure events.

## Quick Start

1. Start Tor Browser and keep it running.
2. Install dependencies:

   ```bash
   npm install
   ```

3. Start with the short wrapper:

   ```bash
   ./td
   ```

4. Show all options and examples:

   ```bash
   ./td --help
   ```

The terminal prints something like:

```text
Open this in Tor Browser: http://xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.onion/
```

Open that onion URL in Tor Browser, click `+`, paste one or more download URLs, and press `Download`.

If only `Local fallback: http://127.0.0.1:18765` is printed, the app could not connect to the Tor Browser control port. A normal browser can open the local fallback URL, but Tor Browser may block direct localhost access depending on configuration.

## Files

Downloads are saved in `downloads/`.

Unfinished tasks keep:

- `filename.part`: temporary downloaded content.
- `filename.torresume.json`: task metadata.

Completed tasks delete their per-file `.torresume.json` by default. Completed history is stored in the project root:

```text
.tor-download-history.json
```

Keep per-file completed metadata if needed:

```bash
./td --keep-completed-meta
```

Use a custom completed-history path:

```bash
./td --history-path /path/to/history.json
```

## CLI Examples

Most options are available directly through `./td`:

```bash
./td --workers 4 --socks-timeout 600000 --request-timeout 600000
./td --workers 6 --retry-max 8 --retry-base 30000
./td --imessage-to +15551234567 --workers 4
./td --proxy socks5h://127.0.0.1:9050 --control-port 9051
./td --direct --no-onion --port 18766
./td --download-dir /path/to/downloads --history-path /path/to/history.json
```

You can still use npm if preferred:

```bash
npm start -- --workers 4 --socks-timeout 600000 --request-timeout 600000
```

Run the raw server without the CLI wrapper:

```bash
npm run server
```

## Environment Variables

The CLI maps options to environment variables, but environment variables still work:

```bash
PORT=18765 \
HOST=127.0.0.1 \
TOR_PROXY=socks5h://127.0.0.1:9150 \
TOR_CONTROL_PORT=9151 \
SOCKS_TIMEOUT_MS=120000 \
REQUEST_TIMEOUT_MS=120000 \
MAX_WORKERS=4 \
AUTO_RETRY_MAX=5 \
AUTO_RETRY_BASE_MS=15000 \
IMESSAGE_TO=your-apple-id@example.com \
DOWNLOAD_DIR=/path/to/downloads \
npm run server
```

If using a system Tor daemon, common ports are:

```bash
./td --proxy socks5h://127.0.0.1:9050 --control-port 9051
```

`socks5h` is important: DNS resolution also goes through Tor, avoiding local DNS leaks.

## Timeouts and Retries

For slow onion downloads, use long timeouts:

```bash
./td --socks-timeout 600000 --request-timeout 600000
```

Transient errors such as `aborted`, `socket hang up`, `ECONNRESET`, `ETIMEDOUT`, `Proxy connection timed out`, and request timeouts are retried automatically. Defaults:

- 5 attempts.
- Initial delay: 15 seconds.
- Exponential backoff.
- Maximum delay: 5 minutes.

Adjust or disable:

```bash
./td --retry-max 8 --retry-base 30000
./td --no-retry
```

Errors such as `HTTP 403`, expired links, and remote refusal of `Range` usually require a new URL, Cookie, or Referer. These are not blindly retried.

## Workers and Token-Limited Downloads

Segmented downloads can help finish before a short-lived token expires:

```bash
./td --workers 4
./td --workers 6
./td --workers 8
```

Suggested progression: start with 4, then try 6, then 8 if the site tolerates it. Too many workers can trigger throttling or `403` responses.

When segmented mode starts, the `.part` file may appear as the full final size in Finder because the file is pre-extended for random writes. The UI progress is the source of truth.

## Cookie and Referer

Some sites require the same login context as Tor Browser. The add-download dialog has optional `Cookie` and `Referer` fields.

Cookie format must be a single HTTP header line:

```text
name1=value1; name2=value2; sid=...
```

Do not share cookies publicly. They may grant access to your logged-in account.

For existing tasks, you can update the metadata JSON while the server is stopped, or use the API:

```bash
curl -X PATCH http://127.0.0.1:18765/api/tasks/TASK_ID \
  -H 'Content-Type: application/json' \
  --data '{"url":"NEW_URL","cookie":"name=value; sid=...","referer":"DOWNLOAD_PAGE_URL"}'
```

Manual JSON edits require restarting the server because tasks are loaded into memory at startup.

## iMessage Notifications

On macOS, the app can send progress to an iPhone through Messages if the Mac is signed in to iMessage:

```bash
./td --imessage-to +15551234567
```

Or use an Apple ID email:

```bash
./td --imessage-to your-apple-id@example.com
```

Default notifications are sent on start, completion, failure, and progress updates at most every 10 minutes and at least every 10% progress. Adjust:

```bash
./td --imessage-to your-apple-id@example.com \
  --imessage-interval 300000 \
  --imessage-percent-step 2
```

macOS may ask for automation permission the first time Messages is used. Notifications include filename, progress, and speed only; they do not include URL, Cookie, or Referer.

## Notes

- The remote server must support HTTP `Range` for safe resume from an existing `.part` file.
- If a token expires, a new direct download URL is required; restarting the app cannot revive an expired token.
- For login-protected downloads, avoid changing Tor identity unless you are ready to log in again and generate a new link.
- Tor Browser's `Safest` security level may disable JavaScript; the UI needs JavaScript.
- The onion UI address is temporary and changes on restart.
- The app listens on `127.0.0.1` by default. Do not expose it publicly.
- Pausing destroys active connections. Resuming creates new Range requests from saved progress.
