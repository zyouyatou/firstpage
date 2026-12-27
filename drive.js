/* 첫장과 구글 드라이브를 잇는 층.
   - 모든 저장은 먼저 이 기기(IndexedDB)에 하고, 뒤이어 드라이브의 '첫장' 폴더로 올린다.
   - 글과 기록은 기기마다 자료 파일을 하나씩 쓰고, 읽을 때 문서마다 가장 나중에 고친 것을 고른다. 그래서 두 기기가 서로의 파일을 덮어쓰지 않는다.
   - 권한은 drive.file 하나. 이 앱이 만든 파일만 보고 고칠 수 있다. */
(() => {
'use strict';
const API = 'https://www.googleapis.com', AUTH = 'https://accounts.google.com/o/oauth2/v2/auth', GSI = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/drive.file', ROOT = '첫장', DATA = '자료 (지우지 마세요)', DAY = 864e5;
const HOME = location.origin + location.pathname.replace(/index\.html$/, '');
const ls = { get: k => { try { return localStorage.getItem('fpd.' + k) } catch { return null } }, set: (k, v) => { try { v == null ? localStorage.removeItem('fpd.' + k) : localStorage.setItem('fpd.' + k, v) } catch {} } };
const cid = () => (window.FIRSTPAGE_CLIENT_ID || ls.get('cid') || '').trim();
const wait = ms => new Promise(r => setTimeout(r, ms)), rnd = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => x.toString(16).padStart(2, '0')).join('');
const err = (code, message) => Object.assign(new Error(message || code), { code });
const $ = q => document.querySelector(q);

/* ── 기기 보관함 ── */
const idb = new Promise((ok, no) => {
  const r = indexedDB.open('firstpage', 1);
  r.onupgradeneeded = () => { for (const s of ['kv', 'docs', 'blobs']) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s) };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
const tx = async (s, mode, f) => { const d = await idb; return new Promise((ok, no) => { const t = d.transaction(s, mode), r = f(t.objectStore(s)); t.oncomplete = () => ok(r?.result); t.onerror = t.onabort = () => no(t.error) }) };
const L = {
  get: (s, k) => tx(s, 'readonly', o => o.get(k)), put: (s, k, v) => tx(s, 'readwrite', o => { o.put(v, k) }), del: (s, k) => tx(s, 'readwrite', o => { o.delete(k) }),
  many: (s, l) => tx(s, 'readwrite', o => { for (const [k, v] of l) o.put(v, k) }), clear: s => tx(s, 'readwrite', o => { o.clear() }),
  each: (s, f) => tx(s, 'readonly', o => { const r = o.openCursor(); r.onsuccess = () => { const c = r.result; if (c) { f(c.key, c.value); c.continue() } } }),
};
const docs = new Map();                       // 'art/번호' → {d,t} 또는 지운 것 {x:1,t}
let tok = null, me = null, dev = null, dirty = false, quota = null, started = false;
const pendUp = new Map();                     // 아직 드라이브에 없는 그림: 번호 → 크기
let bins = [];                                // 드라이브에서 지울 파일 [{g,forever}]

/* ── 로그인 ── */
const live = () => tok && tok.exp - 60e3 > Date.now();
function goAuth(prompt) {
  const state = rnd(12); ls.set('state', state); ls.set('hash', location.hash || '');
  if (prompt === 'none') ls.set('try', String(Date.now()));
  const q = new URLSearchParams({ client_id: cid(), redirect_uri: HOME, response_type: 'token', scope: SCOPE, state, include_granted_scopes: 'false', prompt });
  if (me?.email && prompt === 'none') q.set('login_hint', me.email);
  leaving = true; location.assign(AUTH + '?' + q);
}
let leaving = false, authErr = '', fresh = false;
/* 구글에서 돌아온 주소를 읽는다. 앱이 주소를 보기 전에 해야 해서 맨 먼저 한다 */
const back = (() => {
  const h = location.hash.slice(1); if (!/(^|&)(access_token|error)=/.test(h)) return null;
  const p = new URLSearchParams(h), ok = p.get('state') && p.get('state') === ls.get('state'), old = ls.get('hash') || '';
  ls.set('state', null); ls.set('hash', null); history.replaceState(null, '', HOME + old);
  if (!ok) { authErr = '로그인을 확인하지 못했어요. 다시 한 번 눌러주세요.'; return null }
  return p;
})();
async function takeToken(p) {
  if (p.get('error')) { const e = p.get('error'); if (e === 'access_denied') authErr = '로그인을 취소했어요. 드라이브에 저장하려면 허용이 필요해요.'; else if (!/_required$/.test(e)) authErr = `구글 로그인에서 문제가 생겼어요. (${e})`; return false }
  if (!(p.get('scope') || '').split(/[\s+]/).includes(SCOPE)) { authErr = '드라이브에 저장하는 권한이 빠졌어요. 다시 로그인하면서 드라이브 항목에 체크해주세요.'; return false }
  tok = { a: p.get('access_token'), exp: Date.now() + (+p.get('expires_in') || 3600) * 1000 }; fresh = true;
  await L.put('kv', 'tok', tok); ls.set('try', null); return true;
}
function lost() { if (tok) { tok.exp = 0; L.put('kv', 'tok', tok) } paint() }
/* 새 창 방식 로그인. 화면이 넘어가는 방식이 막힌 브라우저용 */
async function popAuth() {
  if (!window.google?.accounts?.oauth2) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = GSI; s.onload = ok; s.onerror = () => no(err('gsi')); document.head.append(s) });
  const r = await new Promise((ok, no) => google.accounts.oauth2.initTokenClient({ client_id: cid(), scope: SCOPE, callback: ok, error_callback: e => no(err(e.type || 'popup')) }).requestAccessToken());
  if (!await takeToken(new URLSearchParams(r))) throw err('denied'); location.reload();
}

/* ── 드라이브 호출 ── */
async function api(path, o = {}, tries = 4) {
  for (let n = 0; ; n++) {
    if (!live()) { paint(); throw err('auth') }
    let r; try { r = await fetch(path.startsWith('http') ? path : API + path, { ...o, headers: { Authorization: 'Bearer ' + tok.a, ...(o.headers || {}) } }) } catch { if (n + 1 < tries && navigator.onLine) { await wait(800 * 2 ** n); continue } throw err('offline') }
    if (r.ok) return r;
    if (r.status === 401) { lost(); throw err('auth') }
    if (r.status === 404) throw err('gone');
    const why = await r.text().catch(() => '');
    if (/storageQuotaExceeded/.test(why)) throw err('full');
    if ((r.status === 429 || r.status >= 500 || /rateLimit/i.test(why)) && n + 1 < tries) { await wait(1000 * 2 ** n + Math.random() * 500); continue }
    throw err('api', `${r.status} ${why.slice(0, 200)}`);
  }
}
const jget = async (p, o) => (await api(p, o)).json(), J = { 'Content-Type': 'application/json; charset=UTF-8' };
const esq = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
async function findAll(q, fields = 'id,name,modifiedTime,md5Checksum,createdTime') {
  const out = []; let pt = '';
  do { const r = await jget(`/drive/v3/files?${new URLSearchParams({ q: q + ' and trashed=false', fields: `nextPageToken,files(${fields})`, pageSize: '1000', spaces: 'drive', orderBy: 'createdTime', ...(pt ? { pageToken: pt } : {}) })}`); out.push(...r.files); pt = r.nextPageToken } while (pt); return out;
}
const dirs = new Map();
function dir(name) {
  if (!dirs.has(name)) { const p = (async () => {
    const key = name === ROOT ? 'root' : 'dir:' + name, saved = await L.get('kv', 'dir:' + name);
    if (saved) try { const f = await jget(`/drive/v3/files/${saved}?fields=id,trashed`); if (!f.trashed) return saved } catch (e) { if (e.code !== 'gone') throw e }
    let id = (await findAll(`mimeType='application/vnd.google-apps.folder' and appProperties has { key='fp' and value='${esq(key)}' }`))[0]?.id;
    if (!id) { const parents = name === ROOT ? undefined : [await dir(ROOT)]; id = (await jget('/drive/v3/files?fields=id', { method: 'POST', headers: J, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents, appProperties: { fp: key } }) })).id }
    await L.put('kv', 'dir:' + name, id); return id;
  })(); dirs.set(name, p); p.catch(() => dirs.delete(name)) }
  return dirs.get(name);
}
async function create(meta, blob) {
  if (blob.size > 4 * 1048576) {
    const r = await api('/upload/drive/v3/files?uploadType=resumable&fields=id', { method: 'POST', headers: { ...J, 'X-Upload-Content-Type': blob.type, 'X-Upload-Content-Length': String(blob.size) }, body: JSON.stringify(meta) });
    return (await api(r.headers.get('Location'), { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob }, 2)).json();
  }
  const b = 'fp' + rnd(12), body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${b}--`]);
  return jget('/upload/drive/v3/files?uploadType=multipart&fields=id', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
}

/* ── 문서 저장소 ── */
const subs = new Map(), due = new Set(); let emitT = 0;
const snapOf = c => { const l = []; for (const [k, v] of docs) if (!v.x && k.startsWith(c + '/')) { const id = k.slice(c.length + 1); l.push({ id, exists: true, data: () => v.d }) } return { docs: l, metadata: { fromCache: false } } };
function emit(c) { due.add(c); if (!emitT) emitT = setTimeout(() => { emitT = 0; const l = [...due]; due.clear(); for (const x of l) for (const f of subs.get(x) || []) f(snapOf(x)) }, 30) }
const chan = 'BroadcastChannel' in window ? new BroadcastChannel('firstpage') : null;
const newer = (a, b) => !b || a.t > b.t || a.t === b.t && JSON.stringify(a) > JSON.stringify(b);
async function write(k, v) {
  const o = docs.get(k); v.t = Math.max(Date.now(), (o?.t || 0) + 1);
  try { await tx('docs', 'readwrite', s => { s.put(v, k) }) } catch (e) { throw err(e?.name === 'QuotaExceededError' ? 'quota_exceeded' : 'store_unavailable') }
  docs.set(k, v); dirty = true; L.put('kv', 'dirty', true); emit(k.split('/')[0]); chan?.postMessage({ l: [[k, v]] }); soon(2500);
}
chan && (chan.onmessage = e => { if (e.data.l) { for (const [k, v] of e.data.l) if (newer(v, docs.get(k))) { docs.set(k, v); emit(k.split('/')[0]) } } if (e.data.tok) { tok = e.data.tok; paint(); soon(100) } if (e.data.out) location.reload() });
const plain = o => JSON.parse(JSON.stringify(o));
const db = {
  collection: c => ({ onSnapshot(f) { if (!subs.has(c)) subs.set(c, new Set()); subs.get(c).add(f); setTimeout(() => f(snapOf(c)), 0); return () => subs.get(c).delete(f) } }),
  doc: k => ({
    set: d => write(k, { d: plain(d) }),
    /* 다른 기기에서 이미 지운 것이면 되살리지 않는다 */
    update: async p => { const o = docs.get(k); if (!o || o.x) return; await write(k, { d: { ...o.d, ...plain(p) } }) },
    delete: () => write(k, { x: 1 }),
    get: async () => { const o = docs.get(k), ok = !!o && !o.x; return { exists: ok, data: () => ok ? o.d : undefined } },
  }),
};

/* ── 그림 ── */
const assets = {
  async upload(blob, o = {}) {
    if (!blob?.size) throw err('invalid_request');
    /* 아주 많이 올릴 때는 기기에 너무 쌓이지 않게 기다린다 */
    for (let n = 0; n < 240 && live() && navigator.onLine && [...pendUp.values()].reduce((a, b) => a + b, 0) > 250 * 1048576; n++) { soon(0); await wait(500) }
    const id = 'f' + rnd(15), ty = o.type || blob.type || 'image/jpeg', b = blob.type === ty ? blob.slice(0, blob.size, ty) : new Blob([blob], { type: ty });
    try { await L.put('blobs', id, { b, z: b.size, at: Date.now(), pend: 1 }) } catch { throw err('quota_or_state') }
    pendUp.set(id, b.size); await write('files/' + id, { d: { n: b.size, ty, at: Date.now() } }); paint();
    return { id, url: '_blob/' + id, sizeBytes: b.size, contentType: ty };
  },
  async list() {
    if (live()) await about().catch(() => {});
    const l = []; for (const [k, v] of docs) if (!v.x && k.startsWith('files/')) l.push({ id: k.slice(6), sizeBytes: v.d.n || 0, contentType: v.d.ty });
    return { assets: l, usage: { files: l.length, bytes: l.reduce((a, x) => a + x.sizeBytes, 0), maxFiles: Infinity, maxBytes: quota?.limit || Infinity, drive: quota } };
  },
  async delete(id, o = {}) {
    const f = docs.get('files/' + id); if (!f || f.x) return { deleted: false };
    if (f.d.g) { bins.push({ g: f.d.g, forever: !!o.forever }); await L.put('kv', 'bins', bins) }
    pendUp.delete(id); await write('files/' + id, { x: 1 }); await L.del('blobs', id).catch(() => {}); paint(); return { deleted: true };
  },
};
const about = async () => { const a = await jget('/drive/v3/about?fields=user(emailAddress,displayName),storageQuota'); quota = { limit: +a.storageQuota?.limit || 0, usage: +a.storageQuota?.usage || 0 }; return a.user || {} };
const downloads = { async save({ filename, data }) {
  const b = data instanceof Blob ? data : new Blob([data]), f = new File([b], filename.normalize('NFC'), { type: b.type || (/\.zip$/.test(filename) ? 'application/zip' : '') });
  if (navigator.standalone && navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return { status: 'saved' } } catch (e) { if (e.name === 'AbortError') throw err('declined') } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 120e3); return { status: 'saved' };
} };

/* ── 드라이브와 맞추기 ── */
let seen = {}, myFile = null, syncT = 0, syncAt = 0, syncing = null, bad = '', lastOk = +ls.get('ok') || 0, pullAt = 0, first = false;
function soon(ms) { const at = Date.now() + ms; if (syncT && syncAt <= at) { if (ms < 2000 || syncAt - Date.now() > ms) return; clearTimeout(syncT) } else clearTimeout(syncT); syncAt = at; syncT = setTimeout(() => { syncT = 0; sync() }, ms) }
const lock = f => navigator.locks ? navigator.locks.request('fp-sync', f) : f();
async function sync(force) {
  if (syncing) { again = true; return syncing }
  if (!started && !force || !live() || leaving) return paint();
  syncing = lock(async () => {
    try {
      if (force || Date.now() - pullAt > 20e3) await pull();
      await sendPics(); await sendDocs(); await emptyBins(); await tidy();
      bad = ''; lastOk = Date.now(); ls.set('ok', String(lastOk)); trim();
    } catch (e) { bad = e.code || 'api'; console.warn('첫장 동기화', e.code, e.message); if (force) throw e; if (bad !== 'auth') soon(bad === 'full' ? 300e3 : 20e3) }
  });
  try { await syncing } finally { syncing = null; paint(); if (again) { again = false; soon(500) } }
}
let again = false;
async function pull() {
  const l = await findAll("appProperties has { key='fp' and value='data' }", 'id,name,modifiedTime,md5Checksum,appProperties'), fresh2 = {}; others = l.filter(f => f.appProperties?.dev !== dev);
  const mine = l.find(f => f.appProperties?.dev === dev); myFile = mine?.id || null; if (!mine && docs.size) dirty = true;
  for (const f of l) {
    fresh2[f.id] = f.md5Checksum; if (seen[f.id] === f.md5Checksum) continue;
    let o; try { o = await jget(`/drive/v3/files/${f.id}?alt=media`) } catch (e) { if (e.code === 'gone') { delete fresh2[f.id]; continue } throw e }
    const put = []; for (const k in o.docs || {}) { const v = o.docs[k]; if (v && v.t && newer(v, docs.get(k))) put.push([k, v]) }
    if (put.length) { await L.many('docs', put); for (const [k, v] of put) { docs.set(k, v); emit(k.split('/')[0]) } chan?.postMessage({ l: put }) }
  }
  seen = fresh2; await L.put('kv', 'seen', seen); pullAt = Date.now();
}
let others = [];
async function sendDocs() {
  if (!dirty) return; dirty = false;
  try {
    /* 다른 탭에서 쓴 것까지 들어가게 기기 보관함에서 다시 모은다 */
    const all = {}; await L.each('docs', (k, v) => { all[k] = v });
    const body = new Blob([JSON.stringify({ v: 1, dev, at: Date.now(), docs: all })], { type: 'application/json' });
    let r; if (myFile) try { r = await jget(`/upload/drive/v3/files/${myFile}?uploadType=media&fields=id,md5Checksum`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body }) } catch (e) { if (e.code !== 'gone') throw e; myFile = null }
    if (!myFile) { const f = await create({ name: `첫장 자료 ${dev.slice(0, 6)}.json`, parents: [await dir(DATA)], appProperties: { fp: 'data', dev } }, body); myFile = f.id; r = await jget(`/drive/v3/files/${f.id}?fields=id,md5Checksum`) }
    seen[myFile] = r.md5Checksum; await L.put('kv', 'seen', seen); if (!dirty) await L.put('kv', 'dirty', false);
    /* 오래 쓰지 않은 기기의 자료 파일은 내용을 모두 합친 뒤 치운다 */
    for (const f of others) if (seen[f.id] === f.md5Checksum && Date.now() - Date.parse(f.modifiedTime) > 60 * DAY) { await api('/drive/v3/files/' + f.id, { method: 'DELETE' }).catch(() => {}); others = others.filter(x => x !== f) }
  } catch (e) { dirty = true; throw e }
}
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg' };
/* 앱이 알려주는 '폴더/이름_번호'에서 번호를 떼고 드라이브에서 보기 좋은 이름으로 */
function want() { const m = new Map(); try { for (const [id, p] of window.fpNames?.() || []) { const f = docs.get('files/' + id); if (f?.d) { const i = p.indexOf('/'); m.set(id, [p.slice(0, i), `${p.slice(i + 1).replace(new RegExp('_' + id + '$'), '')}.${EXT[f.d.ty] || 'jpg'}`]) } } } catch {} return m }
async function pool(l, n, f) { let i = 0, bad2 = null; await Promise.all(Array.from({ length: Math.min(n, l.length) }, async () => { while (i < l.length && !bad2) { const x = l[i++]; try { await f(x) } catch (e) { bad2 = e } } })); if (bad2) throw bad2 }
const tried = new Set();
async function sendPics() {
  const ids = [...pendUp.keys()]; if (!ids.length) return; const W = want();
  await pool(ids, 3, async id => {
    const o = await L.get('blobs', id), f = docs.get('files/' + id); if (!o || !f || f.x) { pendUp.delete(id); return }
    if (!f.d.g) {
      let g = null; if (tried.has(id)) g = (await findAll(`appProperties has { key='fid' and value='${id}' }`))[0]?.id; tried.add(id);
      const [folder, name] = W.get(id) || ['그림', `${id}.${EXT[f.d.ty] || 'jpg'}`];
      g ||= (await create({ name, parents: [await dir(folder)], appProperties: { fid: id } }, o.b)).id;
      const now = docs.get('files/' + id); if (!now || now.x) { bins.push({ g, forever: true }); await L.put('kv', 'bins', bins); pendUp.delete(id); return }
      await write('files/' + id, { d: { ...now.d, g, nm: folder + '/' + name } });
    }
    await L.put('blobs', id, { ...o, pend: 0 }); pendUp.delete(id); tried.delete(id); paint();
  });
}
async function emptyBins() { while (bins.length) { const x = bins[0]; try { await api('/drive/v3/files/' + x.g, x.forever ? { method: 'DELETE' } : { method: 'PATCH', headers: J, body: '{"trashed":true}' }) } catch (e) { if (e.code !== 'gone') throw e } bins.shift(); await L.put('kv', 'bins', bins) } }
async function tidy() {
  const l = []; for (const [id, [folder, name]] of want()) { const f = docs.get('files/' + id); if (f?.d?.g && f.d.nm !== folder + '/' + name) l.push([id, folder, name, f.d]) }
  await pool(l, 3, async ([id, folder, name, d]) => {
    const was = (d.nm || '').split('/')[0], q = new URLSearchParams({ fields: 'id' });
    if (was !== folder) { q.set('addParents', await dir(folder)); if (was) q.set('removeParents', await dir(was)) }
    try { await api(`/drive/v3/files/${d.g}?${q}`, { method: 'PATCH', headers: J, body: JSON.stringify({ name }) }) } catch (e) { if (e.code !== 'gone') throw e; return }
    const now = docs.get('files/' + id); if (now?.d) await write('files/' + id, { d: { ...now.d, nm: folder + '/' + name } });
  }); if (l.length) await sendDocs();
}
/* 기기에 남겨두는 큰 그림은 400MB까지. 넘으면 오래된 것부터 비운다(드라이브에는 그대로) */
let trimAt = 0; async function trim() { if (Date.now() - trimAt < 600e3) return; trimAt = Date.now(); const l = []; let n = 0; await L.each('blobs', (k, v) => { if (!v.pend && v.z > 250e3) { l.push([k, v.at, v.z]); n += v.z } }); l.sort((a, b) => a[1] - b[1]); while (n > 400 * 1048576 && l.length) { const x = l.shift(); n -= x[2]; await L.del('blobs', x[0]) } }

/* ── 화면: 시작 화면과 상태 알림 ── */
const css = `#gate{position:fixed;inset:0;z-index:50;background:var(--bg,#fff);display:grid;place-items:center;padding:24px;overflow:auto}#gate>div{width:100%;max-width:440px;display:grid;gap:16px}#gate img{width:84px;height:84px;border-radius:24px}#gate h1{font-size:30px}#gate p{line-height:1.65}#gate .e{color:var(--red,#d8412c)}#gate code{display:block;font:14px/1.5 ui-monospace,monospace;background:var(--pale,#edf2fe);border-radius:14px;padding:11px 14px;overflow-wrap:anywhere;user-select:all}#gate .bare{justify-self:start;padding-inline:0;color:var(--sub)}
#sync{position:fixed;z-index:6;left:14px;right:14px;margin:0 auto;width:max-content;top:calc(10px + env(safe-area-inset-top));display:flex;align-items:center;gap:10px;max-width:calc(100vw - 28px);padding:9px 10px 9px 18px;border-radius:26px;background:#1f2c52;color:#fff;font-size:14px;line-height:1.4;box-shadow:0 6px 24px #0004}#sync[hidden]{display:none}#sync button{background:#fff;color:#1f2c52;min-height:38px;padding:6px 16px;white-space:nowrap}#sync.q{padding:9px 18px}`;
const el = (h, p = document.body) => { const t = document.createElement('template'); t.innerHTML = h.trim(); const n = t.content.firstChild; p.append(n); return n };
let gateEl = null;
function gate(html) { if (!gateEl) gateEl = el('<div id="gate" role="dialog" aria-label="첫장 시작하기"><div></div></div>'); gateEl.firstChild.innerHTML = `<img src="icon-192.png" alt="">` + html; return gateEl }
const ungate = () => { gateEl?.remove(); gateEl = null };
const h = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function setup() {
  const g = gate(`<h1>첫장</h1><p>구글 로그인을 쓰려면 이 주소를 구글에 한 번 등록해야 해요. 구글 클라우드에서 아래 두 칸을 그대로 넣어주세요.</p><p><b>승인된 자바스크립트 원본</b></p><code>${h(location.origin)}</code><p><b>승인된 리디렉션 URI</b></p><code>${h(HOME)}</code><label class="f">만들어진 클라이언트 ID<input id="gcid" placeholder="숫자와 글자.apps.googleusercontent.com" autocomplete="off" spellcheck="false"></label><p class="e" role="alert"></p><div><button class="pri">이 기기에서 쓰기</button></div><p class="sub">config.js 파일에 넣어두면 다른 기기에서는 이 화면이 나오지 않아요.</p>`);
  g.querySelector('.pri').onclick = () => { const v = g.querySelector('#gcid').value.trim(); if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(v)) return g.querySelector('.e').textContent = '클라이언트 ID는 .apps.googleusercontent.com으로 끝나요. 비밀번호(클라이언트 보안 비밀)가 아닌지 확인해주세요.'; ls.set('cid', v); location.reload() };
}
function login() {
  const g = gate(`<h1>첫장</h1><p>그림과 글은 내 구글 드라이브의 ‘첫장’ 폴더에 저장돼요. 첫장은 자기가 만든 파일만 볼 수 있고, 드라이브의 다른 파일은 볼 수 없어요.</p>${authErr ? `<p class="e" role="alert">${h(authErr)}</p>` : ''}<div><button class="pri">구글로 시작하기</button></div><button class="bare">로그인이 안 되면 새 창으로 해보기</button>`);
  g.querySelector('.pri').onclick = () => goAuth('select_account');
  g.querySelector('.bare').onclick = e => popAuth().catch(x => { if (gateEl) { authErr = x.code === 'popup_closed' ? '로그인 창이 닫혔어요. 다시 눌러주세요.' : authErr || '새 창을 열지 못했어요. 팝업 차단을 풀고 다시 해주세요.'; login() } });
}
let bar = null, busyAt = 0;
function paint() {
  if (!started) return; bar ||= el('<div id="sync" role="status" hidden></div>');
  const n = pendUp.size; busyAt = n ? busyAt || Date.now() : 0; let t = '', b = '';
  if (!live() && navigator.onLine) { t = '드라이브 연결이 끊겼어요. 지금 쓰는 건 이 기기에 저장돼요.'; b = '다시 연결' }
  else if (!navigator.onLine) { if (n || dirty) t = '인터넷이 끊겼어요. 연결되면 드라이브에 저장할게요.' }
  else if (bad === 'full') t = '구글 드라이브가 가득 찼어요. 공간을 비우면 이어서 저장할게요.';
  else if (bad && bad !== 'auth' && bad !== 'offline') t = '드라이브에 저장하지 못했어요. 잠시 뒤 다시 할게요.';
  else if (n && Date.now() - busyAt > 1500) t = `드라이브에 그림을 올리는 중, ${n}개 남음`;
  else if (n) setTimeout(paint, 1600);
  const key = t + b; if (bar.dataset.k === key) return; bar.dataset.k = key; bar.hidden = !t; bar.className = b ? '' : 'q'; bar.textContent = t;
  if (b) { const x = document.createElement('button'); x.textContent = b; x.onclick = () => goAuth(ls.get('no') ? 'select_account' : 'none'); bar.append(x) }
  /* 알림이 제목을 가리지 않게 화면을 그만큼 내린다 */
  document.body.style.paddingTop = t ? bar.offsetHeight + 14 + 'px' : '';
}
/* 앱(보관함)에서 쓰는 정보와 동작 */
window.fpDrive = {
  info: () => ({ email: me?.email || '', pend: pendUp.size, dirty: dirty || !!syncing, live: live(), lastOk, quota, bad }),
  now: () => { pullAt = 0; return live() ? sync() : Promise.resolve() },
  async out() { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(tok?.a || ''), { method: 'POST', mode: 'no-cors' }) } catch {} await wipeLocal(); chan?.postMessage({ out: 1 }); location.reload() },
};
async function wipeLocal() { leaving = true; for (const s of ['docs', 'blobs', 'kv']) await L.clear(s); for (const k of ['ok', 'try', 'no']) ls.set(k, null) }

/* ── 토큰 이어가기: 한 시간마다 만료된다. 쓰는 데 방해되지 않는 때에만 화면을 잠깐 넘긴다 ── */
let touched = Date.now(); for (const e of ['pointerdown', 'keydown', 'input', 'scroll']) addEventListener(e, () => touched = Date.now(), { capture: true, passive: true });
const quiet = () => !$('dialog[open]') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') && !document.activeElement?.isContentEditable;
const mayTry = () => navigator.onLine && Date.now() - (+ls.get('try') || 0) > 600e3 && !leaving && !syncing;
function keep(coming) { if (!started || !tok) return; const left = tok.exp - Date.now(); if (left < (coming ? 12 : 4) * 60e3 && quiet() && mayTry() && (coming || Date.now() - touched > 45e3) && document.visibilityState === 'visible') goAuth('none'); else paint() }
setInterval(() => { keep(false); if (started && live() && document.visibilityState === 'visible' && Date.now() - pullAt > 60e3) sync() }, 15e3);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keep(true); if (Date.now() - pullAt > 20e3) soon(200) } else if (dirty || pendUp.size) soon(0) });
addEventListener('online', () => { bad = ''; soon(500); paint() }); addEventListener('offline', paint);

/* ── 시작 ── */
let open; const ready = new Promise(r => open = r);
window.claude = { use: n => ready.then(() => ({ db, assets, downloads })[n] || null) };
async function start() {
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));
  if (!cid()) return setup();
  if (!('serviceWorker' in navigator)) return gate('<h1>첫장</h1><p class="e">이 브라우저에서는 첫장을 열 수 없어요. 크롬, 사파리, 엣지의 최신 버전으로 열어주세요. 사파리의 개인정보 보호 창이나 시크릿 창에서도 열리지 않을 수 있어요.</p>');
  navigator.serviceWorker.addEventListener('message', e => { if (e.data?.need && live() === false) paint(); else if (e.data?.need) lost() });
  await navigator.serviceWorker.register('sw.js'); await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await Promise.race([new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })), wait(2500)]);
  if (!navigator.serviceWorker.controller && !sessionStorage.fpr) { sessionStorage.fpr = 1; if (back?.get('access_token')) await takeToken(back); return location.reload() } delete sessionStorage.fpr;
  const kv = {}; await L.each('kv', (k, v) => { kv[k] = v }); tok = kv.tok || null; me = kv.me || null; dirty = !!kv.dirty; bins = kv.bins || []; seen = kv.seen || {};
  dev = kv.dev; if (!dev) { dev = rnd(8); await L.put('kv', 'dev', dev) }
  if (back) { const ok = await takeToken(back); ls.set('no', ok ? null : '1'); }
  await L.each('docs', (k, v) => { docs.set(k, v) }); await L.each('blobs', (k, v) => { if (v.pend) pendUp.set(k, v.z) });
  if (!live() && me && mayTry()) return goAuth('none');
  if (!live() && !me) return login();
  if (live() && navigator.onLine && (fresh || !me)) {
    gate(me ? '<h1>첫장</h1><p>드라이브와 연결하는 중이에요.</p>' : '<h1>첫장</h1><p>드라이브에서 그림과 글을 불러오는 중이에요. 처음에는 조금 걸릴 수 있어요.</p>');
    try {
      const u = await about();
      if (me?.email && u.emailAddress && me.email !== u.emailAddress) { const left = dirty || pendUp.size; const g = gate(`<h1>다른 계정이에요</h1><p>이 기기에는 <b>${h(me.email)}</b>의 첫장이 있는데, 지금은 <b>${h(u.emailAddress)}</b>로 로그인했어요.</p>${left ? '<p class="e">아직 드라이브에 올라가지 않은 내용이 있어요. 새 계정으로 바꾸면 그 내용은 사라져요.</p>' : '<p>바꿔도 원래 계정의 드라이브에 있는 그림과 글은 그대로 있어요.</p>'}<div style="display:flex;flex-wrap:wrap;gap:8px"><button class="pri">원래 계정으로 로그인</button><button class="alt">새 계정으로 바꾸기</button></div>`);
        return new Promise(() => { g.querySelector('.pri').onclick = () => { L.del('kv', 'tok'); goAuth('select_account') }; g.querySelector('.alt').onclick = async () => { const t = tok; await wipeLocal(); leaving = false; await L.put('kv', 'tok', t); location.reload() } }) }
      if (!me) { await sync(true); first = true }
      me = { email: u.emailAddress || '', name: u.displayName || '' }; await L.put('kv', 'me', me);
    } catch (e) { if (!me) { if (e.code === 'auth') { authErr = '로그인이 만료됐어요. 다시 눌러주세요.'; return login() } const g = gate(`<h1>첫장</h1><p class="e">드라이브에 연결하지 못했어요.${/accessNotConfigured|has not been used|SERVICE_DISABLED/.test(e.message) ? ' 구글 클라우드에서 ‘Google Drive API’를 사용으로 바꿨는지 확인해주세요. 방금 켰다면 몇 분 뒤에 돼요.' : ' 인터넷 연결을 확인하고 다시 해주세요.'}</p><div><button class="pri">다시 하기</button></div>`); g.querySelector('.pri').onclick = () => location.reload(); return } }
  }
  started = true; ungate(); open(); navigator.storage?.persist?.().catch(() => {}); paint(); soon(first ? 3000 : 300);
}
const boot = () => start().catch(e => { console.error(e); const g = gate(`<h1>첫장</h1><p class="e">첫장을 열지 못했어요. 시크릿 창이라면 일반 창에서 열어주세요.</p><p class="sub">${h(e?.message || e)}</p><div><button class="pri">다시 하기</button></div>`); g.querySelector('.pri').onclick = () => location.reload() });
document.readyState === 'loading' ? addEventListener('DOMContentLoaded', boot) : boot();
})();
