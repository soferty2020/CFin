'use strict';
// End-to-end HTTP checks of the built API (dist/) against a real PostgreSQL.
// The database is wiped, so only a local database named cfin_http_disposable is accepted.
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const pg = require('pg');

const url = process.env.CFIN_HTTP_TEST_PG_URL;
const allowed = (() => {
  try {
    const {hostname, pathname} = new URL(url);
    return ['127.0.0.1', 'localhost'].includes(hostname) && pathname === '/cfin_http_disposable';
  } catch { return false; }
})();
const skip = !allowed && 'CFIN_HTTP_TEST_PG_URL is not a local cfin_http_disposable database';
const port = 3917, origin = 'http://cfin.test', password = 'initial-password-123';
let child, db, log = '', session = '';

async function call(method, path, body, cookie = session) {
  const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method,
    headers: {origin, cookie, 'content-type': 'application/json'},
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return {status: response.status, json, cookie: response.headers.get('set-cookie')?.split(';')[0]};
}
const login = (pw, name = 'admin') => call('POST', '/auth/login', {login: name, password: pw}, '');
const today = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Novosibirsk', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());

before(async () => {
  if (skip) return;
  db = new pg.Client({connectionString: url});
  await db.connect();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await db.query(readFileSync(join(__dirname, '../../db/init.sql'), 'utf8'));
  child = spawn(process.execPath, [join(__dirname, '../dist/index.js')], {
    env: {...process.env, DATABASE_URL: url, PORT: String(port), APP_ORIGIN: origin, ADMIN_LOGIN: 'admin', ADMIN_PASSWORD: password},
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  for (let i = 0; i < 100 && !log.includes('CFin API ready'); i++) await new Promise(r => setTimeout(r, 50));
  assert.match(log, /CFin API ready/);
  session = (await login(password)).cookie;
  assert.ok(session);
});
after(async () => { child?.kill(); await db?.end(); });

test('account: opening balance is validated, may be negative, and is kept when omitted', {skip}, async () => {
  const created = await call('POST', '/accounts', {name: 'Overdraft', kind: 'cash', openingBalance: '-500.25'});
  assert.equal(created.status, 201);
  assert.equal(created.json.opening_balance, '-500.25');
  const path = '/accounts/' + created.json.id;
  const renamed = await call('PATCH', path, {name: 'Renamed'});
  assert.deepEqual([renamed.json.name, renamed.json.kind, renamed.json.opening_balance], ['Renamed', 'cash', '-500.25']);
  for (const openingBalance of ['abc', '1.234', '', null, 5]) {
    assert.equal((await call('POST', '/accounts', {name: 'Bad', kind: 'bank', openingBalance})).status, 400);
    assert.equal((await call('PATCH', path, {openingBalance})).status, 400);
  }
});

test('dates outside the working range are rejected for every write; linked account deletion explains itself', {skip}, async () => {
  const account = (await call('POST', '/accounts', {name: 'A', kind: 'bank'})).json.id;
  const other = (await call('POST', '/accounts', {name: 'B', kind: 'bank'})).json.id;
  const group = (await call('POST', '/categories/groups', {name: 'G'})).json.id;
  const subgroup = (await call('POST', '/categories/subgroups', {name: 'S', parentId: group})).json.id;
  const categoryId = (await call('POST', '/categories/categories', {name: 'C', parentId: subgroup})).json.id;
  const entry = {entryDate: today, categoryId, direction: 'income', amount: '10.00', accountId: account};
  const transfer = {date: today, sourceAccountId: account, targetAccountId: other, amount: '4.00'};
  const baseline = {amount: '1.00', reason: 'test', firstActivation: false, reconciled: false, revision: 0};
  const saved = await call('POST', '/entries', entry);
  assert.equal(saved.status, 201);
  assert.equal((await call('POST', '/transfers', transfer)).status, 201);
  const farFuture = `${Number(today.slice(0, 4)) + 6}-01-01`;
  for (const bad of ['0202-12-24', '2019-12-31', farFuture]) {
    assert.equal((await call('POST', '/entries', {...entry, entryDate: bad})).status, 400, bad);
    assert.equal((await call('PATCH', '/entries/' + saved.json.id, {...entry, entryDate: bad})).status, 400, bad);
    assert.equal((await call('POST', '/transfers', {...transfer, date: bad})).status, 400, bad);
    assert.equal((await call('PUT', `/account-baselines/${account}/${bad}`, baseline)).status, 400, bad);
  }
  assert.equal((await call('GET', '/daily-balances?month=' + today.slice(0, 7))).status, 200);
  const refused = await call('DELETE', '/accounts/' + account);
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /Нельзя удалить счёт/);
  assert.equal((await call('POST', '/entries', {...entry, categoryId: account})).status, 400, 'unknown category');
  // A misdated row written before this check is named, so that it can be found.
  await db.query("UPDATE entries SET entry_date='0202-12-24' WHERE id=$1", [saved.json.id]);
  const blocked = await call('GET', '/daily-balances?month=' + today.slice(0, 7));
  assert.equal(blocked.status, 413);
  assert.match(blocked.json.error, /0202-12-24/);
  assert.equal((await call('DELETE', '/entries/' + saved.json.id)).status, 204);
});

test('malformed and oversized requests get 4xx and never reach the log', {skip}, async () => {
  assert.equal((await call('POST', '/auth/login', '{"login":"admin","password":"LEAK-MARKER",}', '')).status, 400);
  assert.equal((await call('POST', '/auth/login', {login: 'x'.repeat(40_000), password: 'LEAK-MARKER'}, '')).status, 413);
  assert.ok(!log.includes('LEAK-MARKER'));
});

test('login attempts are limited per login, including parallel ones', {skip}, async () => {
  const statuses = [];
  for (let round = 0; round < 4; round++) statuses.push(...await Promise.all(Array.from({length: 4}, async () => (await login('wrong', 'victim')).status)));
  assert.equal(statuses.filter(s => s === 401).length, 10);
  assert.equal(statuses.filter(s => s === 429).length, 6);
  // Other logins are unaffected, and a success clears the counter.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 9; i++) assert.equal((await login('wrong')).status, 401);
    assert.equal((await login(password)).status, 200);
  }
});

test('password change ends other sessions, keeps this one and disables the old password', {skip}, async () => {
  const next = 'changed-password-456', other = (await login(password)).cookie;
  assert.equal((await call('POST', '/auth/password', {currentPassword: password, newPassword: next}, '')).status, 401);
  assert.equal((await call('POST', '/auth/password', {currentPassword: password, newPassword: 'short'})).status, 400);
  assert.equal((await call('POST', '/auth/password', {currentPassword: 'wrong', newPassword: next})).status, 400);
  assert.equal((await call('GET', '/auth/me', undefined, other)).status, 200);
  assert.equal((await call('POST', '/auth/password', {currentPassword: password, newPassword: next})).status, 200);
  assert.equal((await call('GET', '/auth/me')).status, 200);
  assert.equal((await call('GET', '/auth/me', undefined, other)).status, 401);
  assert.equal((await login(password)).status, 401);
  assert.equal((await login(next)).status, 200);
});

test('API survives losing its idle database connections', {skip}, async () => {
  await db.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(child.exitCode, null);
  assert.equal((await call('GET', '/auth/me')).status, 200);
  assert.match(log, /Idle database connection lost/);
});
