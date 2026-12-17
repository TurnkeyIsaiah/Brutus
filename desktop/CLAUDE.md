# CLAUDE.md

Astra 6 reviews this app (web and desktop) and should read HANDOFF.md at the repo root first. It is the live redesign handoff.

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Brutus.ai Desktop is an Electron-based real-time AI sales coaching application. It captures the rep's microphone audio (and, optionally, the prospect's system audio via screen-capture loopback) during sales calls, streams it to a backend service for transcription and analysis, and displays live coaching feedback in an always-on-top overlay window.

## Development Commands

### Running the Application
```bash
npm start                # Launch the Electron app in development mode
```

Electron 42+ no longer downloads its binary during `npm install`; the first `npm start` (or `npx electron --version`) downloads it.

The installed app and `npm start` share the `brutus-desktop` userData folder, so a running installed copy holds the single-instance lock and a dev launch just focuses it and exits. To run beside it, give the dev build its own profile: `BRUTUS_USER_DATA=<some folder> npm start` (ignored in packaged builds).

### Building for Distribution
```bash
npm run build           # Build for current platform
npm run build:win       # Build Windows installer (NSIS)
npm run build:mac       # Build macOS .dmg
npm run build:linux     # Build Linux AppImage
```

Build output is placed in the `dist/` directory.

### Releasing (CI)

Pushing a version tag (`vX.Y.Z`) triggers `.github/workflows/release.yml`, which builds the Windows/macOS/Linux installers on their native runners and publishes them — plus the `latest*.yml` feeds that `electron-updater` reads — to a GitHub Release for that tag. Typical flow: bump the version in `package.json` (and the settings "About" label), commit, then `git tag vX.Y.Z && git push origin vX.Y.Z`. The workflow uses the default `GITHUB_TOKEN`. macOS builds are code-signed (Developer ID) and notarized using the `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_ID_PASSWORD`, and `APPLE_TEAM_ID` repo secrets (scoped to the macOS runner). Build config is wrapped by `desktop/electron-builder.config.js`, which turns on notarization only when those Apple credentials are present (electron-builder 26 reads them from the environment), and otherwise builds unsigned, so local `npm run build` still works without certs. Mac builds produce DMG + ZIP; the ZIP is what Mac auto-update installs. Windows builds are currently unsigned (no certificate yet), so Windows shows a SmartScreen warning on first install.

The workflow's `test` job (Windows runner: `npm test` then `npm run test:smoke`, which launches the real app with Playwright) must pass before any build job runs. Third-party actions are pinned to commit SHAs. The manual `rebuild-mac` run refuses to publish unless it runs on exactly the tag matching `package.json`'s version.

### Tests

```bash
npm test             # unit tests (node:test): capture session, outbox, capture intent, monitoring controller, main.js IPC/security against a fake electron
npm run test:smoke   # launches the real app (Playwright) and checks pages, bridges, CSP and settings policy
```

## Architecture

### Window System (Dual Window Pattern)

The application uses two separate Electron windows:

1. **Main Window** (`renderer/app/index.html`, the bundled Paper UI)
   - Login/signup, dashboard, calls, roleplay, in-app Settings, logout
   - Start/Stop monitoring button (desktop only)
   - Can be hidden to system tray (doesn't close on minimize)

2. **Overlay Window** (`renderer/overlay.html`)
   - Always-on-top floating panel for live coaching (standard live calls only;
     cold-call mode is archived server-side and roleplay runs in the main window)
   - Excluded from screen capture (`setContentProtection(true)`)
   - Displays real-time Brutus feedback during calls
   - Shows metrics: talk ratio, interrupts, duration
   - Audio visualizer bars (32 bars, FFT visualization)
   - Only visible when monitoring is active
   - Draggable and resizable. Moves keep the remembered size (`overlaySize` in `src/main.js`) and never write the live size back: at 125% DPI the frameless window reports its width a pixel or two off, and `setPosition` (= `setBounds` with the live size) grew the panel on every drag
   - On top at the `'screen-saver'` level, set explicitly after creation and on every show (the `alwaysOnTop` constructor option alone does not take on Windows)
   - Has its own button in the Brutus taskbar group (`skipTaskbar: false`) so the taskbar preview can show it

Each window has its own preload (`src/preload-main.js`, `src/preload-overlay.js`, `src/preload-mascot.js`) exposing only the `window.brutus.*` functions that window uses. A third window, Lil Brutus (`renderer/lil-brutus.html`), is the always-on-top mascot.

### Audio and Screen Capture Flow

1. **Overlay window requests microphone access** via `getUserMedia()` (rep channel)
   - 16kHz sample rate for efficiency
   - Echo cancellation and noise suppression are **disabled** to preserve both voices

2. **Overlay window optionally captures system/screen audio** via `getDisplayMedia()` (prospect channel)
   - User picks a screen/window source; system audio loopback becomes the prospect channel
   - Falls back to rep-only audio if screen/system audio capture is unavailable

3. **Overlay window captures screenshots** via the selected screen source
   - A screenshot rides on the first audio chunk after 2 minutes have passed since the last one
   - Drawn to a canvas and converted to JPEG base64, downscaled to max 960×540
   - Screenshot is omitted (null) when screen capture is disabled or fails

4. **Dual MediaRecorders record in short chunks that end when someone stops talking** (see Audio Chunk Timing)
   - Format: `audio/webm;codecs=opus`
   - Rep and prospect channels are recorded separately and base64-encoded
   - Sent (with an optional screenshot) via WebSocket to the backend as `monitoring_data`

5. **Real-time visualization** using Web Audio API
   - `AnalyserNode` with FFT size 64
   - Updates 32 frequency bars at ~60fps

### Backend Communication

**REST API** (default: `https://api.brutusai.coach`, configurable in settings):
- `POST /auth/login` - User authentication
- `POST /auth/signup` - User registration
- `GET /auth/providers` - Whether to show "Continue with Google" (`googleDesktop`)
- `GET /auth/google` (opened in the system browser), `POST /auth/google/desktop` - Google sign-in, see below
- `GET /auth/me` - Verify token validity
- `GET /user/dashboard` - Fetch user stats
- `POST /live/start` - Start coaching session
- `POST /live/end` - End coaching session

Mode-specific routes also exist for cold-call (`/coldcall/*`), roleplay (`/roleplay/*`), TTS (`/tts`), notes (`/notes`), and research (`/research`).

Every backend request carries an `X-Brutus-Client: brutus-desktop` header so the backend can identify the desktop client by an explicit header rather than by the absence of an `Origin` header (security audit BR-14). In `renderer/app/app.js` this is added in `authFetch`; in `renderer/overlay.html` a scoped `window.fetch` wrapper tags only requests bound for `API_URL`. The same identifier is included in the WebSocket auth message as `client: 'brutus-desktop'`, since WS handshakes cannot send custom headers.

**WebSocket** (`/ws`, derived from the API URL with `http`→`ws`):
- After the socket opens, the client sends an auth message: `{ type: 'auth', token }`
- Sends `monitoring_data` messages with dual-channel audio and an optional screenshot
  - Payload structure: `{ type: 'monitoring_data', payload: { sessionId, repAudio, prospectAudio, screenshot, timestamp, timeIntoCall, mimeType, aiNotesEnabled } }`
  - `repAudio` / `prospectAudio`: base64-encoded audio chunks (audio/webm); either may be null
  - `screenshot`: base64-encoded JPEG image (or null when not captured this chunk)
  - `timestamp`: Unix timestamp in milliseconds
  - `timeIntoCall`: Seconds elapsed since monitoring started
  - `aiNotesEnabled`: whether the AI notes toggle is on
- Receives `brutus_feedback` (shown only when `payload.coach === true`), `chat_response`, and `OUT_OF_TOKENS` (auto-stops the session)
- Receives "say this" events (backend `feature/say-this-lines`; absent on older backends), each routed to a `deps.ui` callback with `{ sinceChunkMs }`, the time since the chunk that triggered it was sent (matched by `timestamp` = that chunk's `timeIntoCall`, otherwise the latest chunk). The overlay logs each one and drives the "say this" card from them (`renderer/say-this-card.js`). The card stays up like feedback, so a slow reader can still use it: a newer card replaces it and the old line moves into the feed as a "Say this" entry (line, why, time); the × (`POST /live/say-this/:id/dismiss {sessionId}` via `session.post`, 404 = already cleared) or a stop clears it without adding it to the feed. `say_this_resolved` is only logged. The card is the one Cluely-style element in the overlay (smoked glass, system sans) and is pinned under the header:
  - `say_this` `{ id, trigger, objectionType, line, why, source, timestamp }` → `ui.onSayThis`
  - `say_this_resolved` `{ id, resolution }` (`used | handled | dismissed | replaced | timeout`) → `ui.onSayThisResolved`
  - `awaiting_rep_reply` `{ sessionId, questionText, timestamp }` → `ui.onAwaitingRepReply`
- Auto-reconnects on disconnect (exponential backoff capped at 30s) if session is active

### Data Persistence

Uses `electron-store` for local storage:
- `authToken` - JWT authentication token
- `user` - User profile object (name, email)
- `settings` - App settings object:
  - `apiUrl` - Backend URL (default: `https://api.brutusai.coach`)
  - `autoStart` - Launch on system startup (default: `false`)
  - `overlayOpacity` - Overlay transparency (default: `0.95`)
  - `audioFeedback` / `minFeedbackInterval` / `ttsVoice` - TTS playback preferences
  - `whiteBackground`, `lilBrutusPos`, `lilBrutusVisible` - Paper UI preferences
- `sessionMode` is removed on startup (left by 1.4.0 and earlier; no longer used)

### System Tray Integration

- App lives in system tray and doesn't quit when windows are closed
- Tray menu provides:
  - Open Brutus (shows main window)
  - Start/Stop Monitoring (toggles overlay)
  - Quit (exits application)
- Single instance lock prevents multiple app instances

### IPC Communication Pattern

Main process (`src/main.js`) exposes handlers via `ipcMain.handle()`:
- All handlers are asynchronous and return promises
- Renderer processes call via `ipcRenderer.invoke()` (wrapped in preload)
- Events from main to renderer use `webContents.send()` for monitoring state changes

Key IPC channels:
- Auth: `get-auth`, `set-auth`, `clear-auth` (clear-auth ends a live call first), `google-sign-in` (resolves when the person has finished in their browser), `cancel-google-sign-in`
- Window: `minimize-window`, `close-window`, `quit-app`
- Monitoring: `start-monitoring` (returns `{ok, reason}`; refused while signed out or while the last call is saving), `stop-monitoring` (fire and forget), `end-monitoring` (waits until the overlay has closed the session; used by logout and account deletion), `is-monitoring`, `get-monitoring-state` (`idle|live|stopping`)
- Overlay handshake: `overlay-ready`, `capture-state`, `overlay-stopped` (overlay → main, sender-checked)
- Capture: `get-screen-sources`, `set-capture-intent` (overlay only; see Screen Capture)
- Overlay: `move-overlay`, `resize-overlay`, gesture channels
- Settings: `get-settings`, `set-settings`
- Main → main window: `monitoring-started`, `monitoring-stopped`, `monitoring-finished` (call saved or failed)

Preload callbacks receive only the payload, never the IPC event, and each `on*` subscription returns an unsubscribe function.

### Feedback Classification

Brutus feedback comes in 4 types (displayed with different colors):
- `critical` - Red, urgent issues (e.g., interrupting prospect)
- `warning` - Orange, important but not critical
- `insight` - Blue, helpful observations
- `good` - Green, positive reinforcement

## Key Implementation Details

### GPU Hardware Acceleration

Hardware acceleration is disabled to prevent GPU-related crashes:
- `app.disableHardwareAcceleration()` called on startup
- Command-line switches: `--disable-gpu` and `--disable-software-rasterizer`
- This fixes "GPU state invalid after WaitForGetOffsetInRange" errors
- No visual performance impact for this application

### Security model

- **Windows**: every BrowserWindow uses `secureWebPreferences()` in `src/main.js`: sandbox on, contextIsolation on, nodeIntegration off, webSecurity on, DevTools only in unpackaged builds (F12 / Ctrl+Shift+I likewise). The backend's CORS allows the null origin the file:// renderer sends, so webSecurity stays on.
- **Navigation**: `lockNavigation()` keeps every window on our own `renderer/` pages and denies popups and webviews; the main window hands https links to the system browser.
- **IPC**: every channel is registered through `handle(channel, [windows], fn)` / `listen(...)`, which refuse any sender that is not one of the named windows showing one of our own pages (`src/ipcGuard.js`). There is no unguarded `ipcMain` registration.
- **Permissions**: `installPermissionPolicy()` allows the microphone for the main window (roleplay) and the overlay, screen capture for the overlay only, and denies everything else.
- **Content-Security-Policy** `<meta>` on every page: scripts only from local files (no inline scripts or handlers anywhere), connections only to the API (plus localhost for dev) and PostHog ingest/config in the main window, fonts from Google Fonts. Images the Paper design used to load from app.paper.design ship locally (`renderer/app/logo.png`, `renderer/app/auth-photo.jpg`).
- **Analytics**: PostHog runs in the main window only, from the local `posthog-js/dist/array.full.no-external.js` bundle with `disable_external_dependency_loading`; autocapture and session replay mask all text and inputs; events are tagged `app: 'desktop'`; dev builds are marked internal. The overlay has no analytics.
- **Settings**: `src/settingsPolicy.js` allow-lists the keys `set-settings` accepts. The installed app only ever uses `https://api.brutusai.coach` (the API URL field is hidden); dev builds may also use `http://localhost:*`.
- **Overlay**: `setContentProtection(true)` keeps it out of screen shares and out of Brutus's own screenshots. Checked on Windows 11: a DWM thumbnail of the overlay (what the taskbar preview draws) captures as empty, so a full-screen share that catches the preview does not show the coaching.

### Google sign-in

`src/googleSignIn.js`. Google refuses sign-ins inside an app's own window, so "Continue with Google" opens the system browser and listens on `127.0.0.1` (random port) for the answer. The backend's "Sign in to the Brutus desktop app?" page posts a two-minute, single-use code there; main swaps it, with a PKCE verifier that never leaves the process, for the same `{ user, token }` a password sign-in returns. The button stays hidden until `GET /auth/providers` answers `googleDesktop: true`, so the backend has to be deployed first. There is no Apple sign-in. The sentence under the button is stored as the person's Terms/Privacy acceptance: change it together with `GOOGLE_POLICY_NOTICE` in the backend. An account with no password (`user.hasPassword === false`) confirms account deletion with its email.

### CSS View Switching

View switching uses a combination of CSS classes and `!important` rules:
- Base `.view` class has `display: none !important`
- Active views have `.view.active` with `display: flex !important`
- The `!important` is necessary because specific view classes (`.login-view`, `.dashboard-view`) need flex layout
- Without `!important`, CSS specificity would cause multiple views to display simultaneously

### Monitoring State Management

`src/monitoringController.js` owns monitoring state in the main process (`idle | live | stopping`). Every way of leaving a call goes through its `requestStop()`, which asks the overlay to stop and waits (up to 45s) for `overlay-stopped`: the Stop button, tray, logout, account deletion, API URL change, quitting (before-quit is held until the call is saved), "Restart now" for an update (the update prompt is also deferred until no call is live), and Alt+F4 on the overlay (the overlay is hidden, not destroyed). If the overlay renderer crashes, main ends the session itself with `/live/end` and builds a fresh overlay on the next start. A start requested while the overlay page is loading is delivered once, on `overlay-ready`.

### Audio Chunk Timing

Audio is recorded continuously but sent in short chunks, so the backend hears each utterance within about a second (needed for "say this" lines). All thresholds are `cfg` values in `capture-session.js`:
- Every `vadPollMs` (50ms) each channel's level is read from its own AnalyserNode (fftSize 2048, separate from the 32-bar visualizer). RMS ≥ `speechRms` (0.01) counts as speech.
- A chunk ends when **either** channel has spoken and then been quiet for `silenceMs` (700ms), even if the other side is still talking. Waiting for both to be quiet would hold an objection until the cap, because replies usually start within 700ms.
- Never shorter than `minChunkMs` (1.5s) on a pause, and always cut at `maxChunkMs` (8s) during a monologue or silence. Silent chunks are still sent, as before.
- At most `maxChunksPerMinute` (24) per trailing minute. The backend allows 30 `monitoring_data` + `chat_message` per minute per user and answers overflow with a `retry` ack, and a retried chunk is a replay that never gets live coaching. While the budget is used up the chunk keeps recording, so it can run past 8s.
- Each flush stops and restarts both recorders, so every chunk is a complete, independently decodable webm file. Cutting at pauses puts the stop/start gap in silence.
- Each chunk includes `timeIntoCall` metadata
- Rep and prospect recorders are flushed together via a serialized flush queue (`enqueueFlush`) to avoid races on stop and to keep both channels aligned
- A final flush runs on session stop so the tail of the call is not dropped
- MediaRecorder state checked before operations to prevent errors
- With `npm start`, the overlay's DevTools console shows `[capture] chunk pause|cap <ms> rep peak … prospect peak …`, `sent seq N` and `ack seq N <status>` (peaks help tune `speechRms`), plus `[say-this] …` lines for the events above.

### Screen Capture Implementation

- The overlay tells main exactly what it wants right before each `getDisplayMedia` call (`set-capture-intent`: `{screenSourceId|null, systemAudio}`). `src/displayMediaIntent.js` turns that into the display-media answer; an intent is single-use and expires after 30s, and a request without one is denied. There is **no fallback to the first screen**.
- "Screen" off or "skip — call audio only": no window is watched and no screenshots are taken, but the computer's call audio is still recorded (product rule). Chromium needs a video source anyway, so the overlay window is used as the carrier and its video track is stopped at once.
- Turning Screen back on mid-call goes through the picker and requests video only.
- Screenshots: one every ~2 minutes of elapsed time (`screenshotMs`), on the next audio chunk, only while a picked window's video track is live; downscaled to max 960×540 JPEG.

### Session Lifecycle

`renderer/capture/capture-session.js` runs one session: `idle → consenting → picking → starting → live → stopping → idle`. `renderer/overlay.js` is only the UI around it. Both load in Node for tests (UMD).

1. Start Monitoring → main shows the overlay → `monitoring-started`
2. Recording-consent notice (audit BR-03); declining stops monitoring. "i have consent" resolves a record of what was accepted (`DISCLOSURE_VERSION`, wording variant, the notice text as shown, the button, shown/accepted times), sent as `consent` with `/live/start` and kept by the server as consent evidence. Change the notice wording (`CONSENT_COPY` in `overlay.js` or the notice in `overlay.html`) only with a new `DISCLOSURE_VERSION`: `test/consentNotice.test.js` fails until you bump it. Signup has a required "I agree to the Terms of Service and Privacy Policy" box (`acceptedTerms: true`).
3. Source picker (if Screen is on)
4. Auth and API URL are read now and snapshotted for the whole session
5. `POST /live/start` → `sessionId`; then the mic (failure → `/live/cancel` and a real message)
6. WebSocket `{type:'auth', token, client}`; the `connected` reply may list `capabilities: ['chunk_ack']`
7. Each time someone stops talking (1.5–8s chunks, see Audio Chunk Timing) the rep + prospect chunks go into `renderer/capture/chunk-outbox.js` with a per-session `seq`; unacked chunks are replayed in order after a reconnect (memory only, max 150, `maxPendingChunks`)
8. Stop: final flush → wait for every chunk to be acked (20s; old backends without acks get an 8s grace) → `POST /live/end {sessionId, lastSeq}` (90s timeout, one retry) → socket closed

Stop at any step cancels cleanly: a generation counter is checked after every await, a late `/live/start` is cancelled with `/live/cancel`, and a late mic grant is released. Close code 4001 (token revoked) ends the session instead of reconnecting. Out-of-tokens / subscription errors end the session and show the server's message.

### Call Recordings

One recording per live call, watched back in the call screen ("Show call recording") with the transcript line being spoken lit up. Settings `recordCalls` and `recordVideo` (both default `true`) switch it off or make it audio only.

- **Recording** (`renderer/capture/call-recorder.js`, driven by `capture-session.js`): mic + computer audio mixed in the session's AudioContext into one track. If the rep picked a window (and video is on), a clone of that window's track capped at 1280x720 / 15 fps is added: `video/webm;codecs=vp8,opus` at ~900 kbps video + 48 kbps audio. No window: `audio/webm;codecs=opus`, started with the call (the computer audio joins the mix when it attaches). A window recording starts once the window is ready (~2 s in). If the window closes or Screen is turned off mid-call the picture stops and the sound carries on; turning Screen back on does not resume the recorded picture. The recording never blocks or breaks the coaching chunks.
- **Record button** (overlay, next to Screen): each call starts recorded when the rep confirms consent (if "Record calls" is on). Pressing it switches recording off for the rest of the call until pressed again: the recorder's tracks are disabled (`track.enabled = false`), so the file holds silence and a black picture and keeps its place in time. Those stretches go to main as `pauses` (`[{ startMs, endMs }]` from the recording's start), up with the upload, and the player skips them and marks lines said then as not recorded. With "Record calls" off in Settings the call starts unrecorded and the button records the rest of it (`recording-begin` with `manual: true` overrides only that setting). `capture-session.setRecording(on)`.
- **Timing**: every chunk carries `chunkStartMs` (and `prospectStartMs`), when its audio began in ms from `startedAt`; `timeIntoCall` is still the send time. The backend turns that into per-line `startSec`. The recording reports `startOffsetMs` (its first frame relative to `startedAt`); the player plays line time minus that offset.
- **Disk** (`src/recordings/recordingStore.js`): `<userData>/recordings/<sessionId>.webm` is appended every second over IPC (`recording-begin` / `recording-data` / `recording-end`, overlay only), with a `<sessionId>.json` sidecar (`recording` → `finishing` → `ready`). Main refuses to record below 500 MB free disk and records audio only below 3 GB. After the call `src/recordings/webmFix.js` (in a worker thread) rewrites the MediaRecorder file with Duration, Cues and known sizes so playback can seek without downloading the whole file. On launch, files a crash left behind are sealed and uploaded; an overlay crash finishes the open file.
- **Upload** (`src/recordings/uploader.js` + `tusUpload.js`): after the call is saved, `POST /calls/recordings/upload {sessionId, bytes, hasVideo, durationMs, startOffsetMs}` gives a one-time token; the file goes straight to the private Supabase bucket with resumable (TUS) uploads in 6 MB chunks (`x-signature` header, no storage key in the app), then `POST /calls/:id/recording/complete` checks the size and only then is the local file deleted. Offline or server trouble: backoff 30 s → 15 min and again next launch, resuming from the server's offset. Only the account that recorded a call uploads it. `CALL_SAVING`/`SESSION_ACTIVE` mean wait; `NO_CALL` (cancelled, too short) deletes the local file. Progress goes to the main window (`getRecordingUploads` / `onRecordingUploads`).
- **Playback** (`renderer/app/call-player.js` + `paperCallRecording` in `paper-ui.js`): the URL comes from `GET /calls/:id/recording` (owner only, signed, 1 hour) when the panel opens; an expired URL is refetched once and playback resumes. Video calls show the picture with the transcript beside it; audio-only keeps the waveform layout. "Delete recording" removes just the file. Calls without a recording say so.
- The overlay is excluded from captures by `setContentProtection`; a window recording only ever contains the picked window. Not verified for whole-screen sharing (the test machine's screens were locked).
- Pre-call notice and source picker wording follow the two settings (`CONSENT_COPY` in `overlay.js`).

### Error Handling

- Start failures show the actual reason (signed out, out of tokens, subscription required, archived mode, no mic, no network) and leave the overlay open to show it
- `/live/end`, notes and research check the response; a failed save is shown as a failure
- A "reconnecting… / N unsent" line under the metrics shows delivery trouble instead of silently dropping audio

## Backend Requirements

This desktop app requires a separate backend service (not included in this repo):
- Expected at `https://api.brutusai.coach` by default (configurable in settings)
- Must implement the REST and WebSocket endpoints listed above
- Handles Whisper transcription and Claude/Brutus AI analysis
- Returns coaching feedback via WebSocket in real-time

## Browser Dashboard Integration

The Brutus system has two components:
1. **Electron Desktop App** (this repo) - Lightweight live monitoring with overlay
2. **Browser Dashboard** - Full-featured web interface at `https://app.brutusai.coach/index.html`

The "open dashboard" button in the footer uses `shell.openExternal()` to launch the browser dashboard:
- Opens the fixed production dashboard URL (`https://app.brutusai.coach/index.html`)
- Opens in the user's default browser
- Allows access to full stats, chat, uploads, and draggable panels not available in the desktop app

## Asset Requirements

Icons should be placed in `assets/`:
- `icon.png` - Main app icon (512x512)
- `icon.ico` - Windows icon
- `icon.icns` - macOS icon
- `tray-icon.png` - System tray icon (16x16 or 32x32)

The app includes fallback logic to create a red placeholder icon if assets are missing.
