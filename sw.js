/* 첫장 서비스 워커: 앱을 인터넷 없이도 열고, 그림(_blob/번호)을 기기 보관함이나 드라이브에서 꺼내 준다 */
const API = 'https://www.googleapis.com', SHELL = 'firstpage-shell-1';
const FILES = ['./', 'config.js', 'drive.js', 'manifest.webmanifest', 'ChangwonDangamRound.woff2', 'icon-192.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x.startsWith('firstpage-') && x !== SHELL).map(x => caches.delete(x)))).then(() => self.clients.claim())));

let dbp;
const open = () => dbp ??= new Promise((ok, no) => {
  const r = indexedDB.open('firstpage', 1);
  r.onupgradeneeded = () => { for (const s of ['kv', 'docs', 'blobs']) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s) };
  r.onsuccess = () => { r.result.onclose = () => dbp = null; r.result.onversionchange = () => { r.result.close(); dbp = null }; ok(r.result) };
  r.onerror = () => { dbp = null; no(r.error) };
});
const get = async (s, k) => { const d = await open(); return new Promise((ok, no) => { const r = d.transaction(s).objectStore(s).get(k); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) }) };
const put = async (s, k, v) => { const d = await open(); return new Promise((ok, no) => { const t = d.transaction(s, 'readwrite'); t.objectStore(s).put(v, k); t.oncomplete = ok; t.onerror = t.onabort = () => no(t.error) }) };
const tell = async m => { for (const c of await self.clients.matchAll()) c.postMessage(m) };

/* 드라이브에 한꺼번에 너무 많이 묻지 않는다 */
let run = 0; const line = [];
const turn = () => run < 8 ? (run++, Promise.resolve()) : new Promise(r => line.push(r));
const done = () => { const n = line.shift(); n ? n() : run-- };
const going = new Map();

async function load(id) {
  const has = await get('blobs', id).catch(() => null);
  if (has) return has.b;
  const f = await get('docs', 'files/' + id);
  if (!f?.d?.g) return 404;
  const tok = await get('kv', 'tok');
  if (!tok || tok.exp < Date.now()) { tell({ need: 1 }); return 401 }
  await turn();
  try {
    for (let n = 0; ; n++) {
      const r = await fetch(`${API}/drive/v3/files/${encodeURIComponent(f.d.g)}?alt=media`, { headers: { Authorization: 'Bearer ' + tok.a } });
      if (r.ok) {
        const b = new Blob([await r.arrayBuffer()], { type: f.d.ty || 'image/jpeg' });
        put('blobs', id, { b, z: b.size, at: Date.now(), pend: 0 }).catch(() => {});
        return b;
      }
      if (r.status === 401) { tell({ need: 1 }); return 401 }
      if (r.status === 404 || n > 2) return r.status;
      await new Promise(x => setTimeout(x, 700 * 2 ** n));
    }
  } finally { done() }
}
async function blob(id) {
  let p = going.get(id);
  if (!p) { p = load(id).catch(() => 503).finally(() => going.delete(id)); going.set(id, p) }
  const b = await p;
  return b instanceof Blob ? new Response(b, { headers: { 'Content-Type': b.type, 'Cache-Control': 'private, max-age=86400' } }) : new Response('', { status: b === 404 ? 404 : 503 });
}
async function shell(e) {
  const c = await caches.open(SHELL), path = new URL(e.request.url).pathname, home = new URL(self.registration.scope).pathname, key = path === home || path === home + 'index.html' ? './' : e.request;
  const old = () => c.match(key, { ignoreSearch: true });
  try {
    const net = fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok && r.type === 'basic') c.put(key, r.clone()); return r });
    net.catch(() => {});
    const slow = new Promise(r => setTimeout(async () => { const o = await old(); if (o) r(o) }, 3500));
    return await Promise.race([net, slow]);
  } catch { return await old() || Response.error() }
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url), base = new URL(self.registration.scope);
  if (e.request.method !== 'GET' || u.origin !== base.origin || !u.pathname.startsWith(base.pathname)) return;
  const p = u.pathname.slice(base.pathname.length);
  e.respondWith(p.startsWith('_blob/') ? blob(decodeURIComponent(p.slice(6))) : shell(e));
});
