// "Continue with Google". Google refuses to sign people in inside an app's own
// window, so this runs in the person's normal browser and comes back over a
// loopback address (RFC 8252, OAuth for native apps):
//
//   1. listen on 127.0.0.1, on a port the system picks
//   2. open <api>/auth/google?desktop_port&desktop_state&desktop_challenge
//   3. the API and Google do the sign-in, the API's page asks the person to
//      confirm, and its button posts { state, code } to
//      http://127.0.0.1:<port>/google/callback (failures arrive there as a GET
//      with ?state&auth_error)
//   4. swap the code and our verifier for a session: POST /auth/google/desktop
//
// The code is useless without the verifier, which never leaves this process,
// and the session token is never in a URL or in the browser. The server side is
// backend/src/lib/googleOAuth.js, "the desktop app".
const http = require('http');
const crypto = require('crypto');

const CALLBACK_PATH = '/google/callback';
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000; // the server's own limit for the trip
const REQUEST_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 8 * 1024;
const ANONYMOUS_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
const ERROR_CODE_RE = /^[a-z_]{1,40}$/;

const PAGES = {
  done: ['You are signed in', 'Go back to the Brutus app. You can close this tab.'],
  failed: ['Sign-in did not finish', 'Go back to the Brutus app to see what happened. You can close this tab.']
};

function page(kind) {
  const [title, text] = PAGES[kind];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Brutus</title><style>
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:#000;color:#FFF8EF;font-family:Georgia,serif;text-align:center}
h1{margin:0;font-size:32px;font-weight:400}p{margin:0;font-size:16px;opacity:.7}</style></head><body><h1>${title}</h1><p>${text}</p></body></html>`;
}

function respond(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    Connection: 'close'
  });
  res.end(body);
}

// The query of a GET, the form of a POST; null for anything else. Never throws:
// any page in the browser can send requests here.
async function readParams(req) {
  const [path, query = ''] = String(req.url).split('?', 2);
  if (path !== CALLBACK_PATH) return null;
  if (req.method === 'GET') return new URLSearchParams(query);
  if (req.method !== 'POST') return null;
  let body = '';
  try {
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) return null;
    }
  } catch (_) {
    return null;
  }
  return new URLSearchParams(body);
}

function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// deps: getApiUrl(), openExternal(url), fetch
function createGoogleSignIn(deps) {
  const timeoutMs = deps.timeoutMs || SIGN_IN_TIMEOUT_MS;
  let current = null;

  async function redeem(apiUrl, code, verifier) {
    let response;
    try {
      response = await deps.fetch(`${apiUrl}/auth/google/desktop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Brutus-Client': 'brutus-desktop' },
        body: JSON.stringify({ code, verifier }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch (_) {
      return { ok: false, code: 'google_failed' };
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body && typeof body.token === 'string' && body.user) {
      return { ok: true, token: body.token, user: body.user, created: body.created === true };
    }
    const reason = body && body.error && body.error.code;
    return { ok: false, code: ERROR_CODE_RE.test(reason || '') ? reason : 'google_failed' };
  }

  // Resolves { ok: true, token, user, created } or { ok: false, code }. Code is
  // one of the server's auth_error codes, or 'cancelled' when the app gave up
  // on this attempt (cancel(), or a newer start()).
  function start({ anonymousId } = {}) {
    cancel();
    const apiUrl = deps.getApiUrl();
    const state = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

    return new Promise((resolve) => {
      let finished = false;
      let answered = false;
      let host = '';
      const attempt = { finish };
      current = attempt;

      const server = http.createServer(async (req, res) => {
        // The Host check keeps a web page that points its own domain at
        // 127.0.0.1 from talking to this server.
        const params = req.headers.host === host ? await readParams(req) : null;
        if (!params) return respond(res, 404, '');
        // Not the sign-in we started (say no and keep waiting for ours), or one
        // that was cancelled while this request was on its way.
        if (finished || answered || !sameText(params.get('state'), state)) return respond(res, 400, page('failed'));
        answered = true;

        const error = params.get('auth_error');
        // Only from the page's form: a code in an address would mean someone
        // went around the question it asks.
        const code = req.method === 'POST' ? params.get('code') : null;
        const result = code && !error
          ? await redeem(apiUrl, code, verifier)
          : { ok: false, code: ERROR_CODE_RE.test(error || '') ? error : 'google_failed' };
        respond(res, 200, page(result.ok && !finished ? 'done' : 'failed'));
        finish(result);
      });

      const timer = setTimeout(() => finish({ ok: false, code: 'google_expired' }), timeoutMs);

      function finish(result) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (current === attempt) current = null;
        server.close(); // the page being sent right now still arrives
        resolve(result);
      }

      server.on('error', (err) => {
        console.error('[google] could not listen:', err && err.code);
        finish({ ok: false, code: 'google_failed' });
      });
      // Loopback only: nothing else on the network can reach it, and Windows
      // Firewall does not ask about it.
      server.listen(0, '127.0.0.1', async () => {
        if (finished) return;
        const { port } = server.address();
        host = `127.0.0.1:${port}`;
        const params = new URLSearchParams({
          desktop_port: String(port),
          desktop_state: state,
          desktop_challenge: challenge
        });
        if (typeof anonymousId === 'string' && ANONYMOUS_ID_RE.test(anonymousId)) params.set('ph', anonymousId);
        try {
          await deps.openExternal(`${apiUrl}/auth/google?${params}`);
        } catch (err) {
          console.error('[google] could not open the browser:', (err && err.message) || err);
          finish({ ok: false, code: 'browser_failed' });
        }
      });
    });
  }

  function cancel() {
    if (current) current.finish({ ok: false, code: 'cancelled' });
  }

  return { start, cancel };
}

module.exports = { createGoogleSignIn };
