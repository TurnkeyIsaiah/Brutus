'use strict';

// "Continue with Google" from the app's side: the loopback server, the code
// swap, and the screen. The browser and the API are played by the test.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { createGoogleSignIn } = require('../src/googleSignIn.js');
const { loadMain } = require('./helpers/fake-electron.js');

const API = 'https://api.brutusai.coach';
const SESSION = { user: { id: 'u1', email: 'rep@example.com' }, token: 'session-token', created: true };

// onOpen(url) plays the person's browser. Returns what reached the API.
function setup({ onOpen, answer = { status: 200, body: SESSION }, timeoutMs } = {}) {
  const requests = [];
  const pages = [];
  const signIn = createGoogleSignIn({
    timeoutMs,
    getApiUrl: () => API,
    fetch: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    },
    openExternal: async (url) => { if (onOpen) onOpen(new URL(url), pages); }
  });
  return { signIn, requests, pages };
}

// The button on the server's confirmation page.
const confirm = (url, code, { state = url.searchParams.get('desktop_state') } = {}) => fetch(
  `http://127.0.0.1:${url.searchParams.get('desktop_port')}/google/callback`,
  { method: 'POST', body: new URLSearchParams({ state, code }) }
);

// The server's redirect when the sign-in failed.
const callback = (url, params) => {
  const target = new URL(`http://127.0.0.1:${url.searchParams.get('desktop_port')}/google/callback`);
  for (const [key, value] of Object.entries({ state: url.searchParams.get('desktop_state'), ...params })) target.searchParams.set(key, value);
  return target;
};

test('the code from the browser, plus the verifier that never left the app, becomes a session', async () => {
  let opened;
  let pageDone;
  const { signIn, requests } = setup({
    onOpen: (url) => { opened = url; pageDone = confirm(url, 'one-time-code').then(async (r) => ({ headers: r.headers, text: await r.text() })); }
  });
  assert.deepEqual(await signIn.start({ anonymousId: 'anon-12345678' }), { ok: true, ...SESSION });

  assert.equal(opened.origin + opened.pathname, `${API}/auth/google`);
  assert.equal(opened.searchParams.get('ph'), 'anon-12345678');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${API}/auth/google/desktop`);
  assert.equal(requests[0].init.headers['X-Brutus-Client'], 'brutus-desktop');
  assert.equal(requests[0].body.code, 'one-time-code');
  assert.equal(crypto.createHash('sha256').update(requests[0].body.verifier).digest('base64url'), opened.searchParams.get('desktop_challenge'));
  assert.ok(!opened.href.includes(requests[0].body.verifier), 'the browser never sees the verifier');

  const shown = await pageDone;
  assert.match(shown.text, /You are signed in/);
  assert.equal(shown.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(shown.text, /session-token|one-time-code/);
  await assert.rejects(confirm(opened, 'again'), 'the app has stopped listening');
});

// A request line no browser library would send as is.
const rawStatus = (port, path) => new Promise((resolve, reject) => {
  let text = '';
  const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
  socket.on('data', (chunk) => { text += chunk; });
  socket.on('error', reject);
  socket.on('close', () => resolve(Number(text.split(' ')[1])));
});

test('requests that are not the sign-in we started are refused and do not end it', async () => {
  const statuses = [];
  const { signIn, requests } = setup({
    onOpen: async (url) => {
      statuses.push((await confirm(url, 'x', { state: 'someone-elses-state' })).status);
      statuses.push((await fetch(new URL('/favicon.ico', callback(url, {})))).status);
      statuses.push((await confirm(url, 'x'.repeat(9000))).status);
      statuses.push((await fetch(callback(url, {}), { method: 'PUT' })).status);
      statuses.push(await new Promise((resolve) => {
        const target = callback(url, { auth_error: 'google_failed' });
        http.get({ host: '127.0.0.1', port: target.port, path: target.pathname + target.search, headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      }));
      for (const path of ['//', 'http://[', '/\\\\']) statuses.push(await rawStatus(url.searchParams.get('desktop_port'), path));
      await confirm(url, 'the-real-one');
    }
  });
  assert.equal((await signIn.start()).ok, true);
  assert.deepEqual(statuses, [400, 404, 404, 404, 404, 404, 404, 404]);
  assert.deepEqual(requests.map((r) => r.body.code), ['the-real-one']);
});

test('the server\'s reasons reach the app, and anything unreadable is a plain failure', async () => {
  const run = async (params, answer) => {
    const reply = (url) => (params.posted ? confirm(url, params.posted) : fetch(callback(url, params)));
    const { signIn } = setup({ answer, onOpen: (url) => { reply(url).then((r) => r.text()); } });
    return signIn.start();
  };
  assert.deepEqual(await run({ auth_error: 'google_cancelled' }), { ok: false, code: 'google_cancelled' });
  assert.deepEqual(await run({ auth_error: '<script>' }), { ok: false, code: 'google_failed' });
  assert.deepEqual(await run({ code: 'in-the-address' }), { ok: false, code: 'google_failed' }, 'a code only counts from the confirmation page');
  assert.deepEqual(await run({}), { ok: false, code: 'google_failed' });
  assert.deepEqual(await run({ posted: 'c' }, { status: 401, body: { error: { code: 'google_expired' } } }), { ok: false, code: 'google_expired' });
  assert.deepEqual(await run({ posted: 'c' }, { status: 200, body: { user: {} } }), { ok: false, code: 'google_failed' });
});

test('a reply that was on its way when the person cancelled is not redeemed', async () => {
  let opened;
  const { signIn, requests } = setup({ onOpen: (url) => { opened = url; } });
  const pending = signIn.start();
  while (!opened) await new Promise((r) => setTimeout(r, 5));
  const port = opened.searchParams.get('desktop_port');
  const form = `state=${opened.searchParams.get('desktop_state')}&code=late`;
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`POST /google/callback HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: ${form.length}\r\n\r\n${form.slice(0, 10)}`);
  await new Promise((r) => setTimeout(r, 50));
  signIn.cancel();
  assert.equal((await pending).code, 'cancelled');
  const closed = new Promise((r) => socket.on('close', r));
  socket.resume();
  socket.write(form.slice(10));
  await closed;
  assert.deepEqual(requests, []);
});

test('cancel, a second click, and a person who never comes back all end the attempt', async () => {
  const { signIn } = setup();
  const first = signIn.start();
  const second = signIn.start();
  assert.deepEqual(await first, { ok: false, code: 'cancelled' });
  signIn.cancel();
  assert.deepEqual(await second, { ok: false, code: 'cancelled' });
  signIn.cancel();

  assert.deepEqual(await setup({ timeoutMs: 30 }).signIn.start(), { ok: false, code: 'google_expired' });
  const blocked = createGoogleSignIn({ getApiUrl: () => API, fetch: () => {}, openExternal: async () => { throw new Error('no browser'); } });
  const realError = console.error;
  console.error = () => {};
  try { assert.deepEqual(await blocked.start(), { ok: false, code: 'browser_failed' }); } finally { console.error = realError; }
});

test('only the main window can start a Google sign-in, and it opens the system browser', async () => {
  const main = await loadMain();
  const contents = main.mainWin().webContents;
  assert.equal(await main.invoke('google-sign-in', { url: 'file:///elsewhere/index.html' }), undefined);
  assert.equal(main.opened, undefined);
  const pending = main.invoke('google-sign-in', contents, {});
  while (!main.opened) await new Promise((r) => setTimeout(r, 5));
  assert.match(main.opened[0], /^https:\/\/api\.brutusai\.coach\/auth\/google\?desktop_port=\d+&/);
  main.invoke('cancel-google-sign-in', contents);
  assert.deepEqual(await pending, { ok: false, code: 'cancelled' });
});

test('the sign-in screen has a Google button, no Apple button, and the Terms notice', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/app/index.html'), 'utf8');
  const block = html.slice(html.indexOf('id="oauth-block"'), html.indexOf('class="p-auth-tabs"'));
  assert.match(block, /id="oauth-google"/);
  assert.match(html, /id="oauth-block" class="p-oauth-block hidden"/, 'hidden until the server says it is available');
  assert.doesNotMatch(html, /oauth-apple|Continue with Apple/);
  // The server stores this sentence as what the person agreed to.
  const notice = block.slice(block.indexOf('id="oauth-terms"')).replace(/^[^>]*>/, '').split('</div>')[0].replace(/<[^>]+>/g, '');
  assert.equal(notice, 'By continuing with Google, you agree to the Terms of Service and Privacy Policy.');
});
