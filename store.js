// CIBS Time local store: entries live on the phone first (IndexedDB), a queue pushes them to Supabase, pulls merge by newer edited_at.
// createStore({db, remote, workerId, all, now}); db from idbDb() in the browser or memoryDb() in tests; remote from supabaseRemote(client).
// Versions: edited_at is stamped on the phone when the entry changes (conflict rule: newer wins, the server trigger refuses older);
// updated_at is the server's stamp and only drives the pull bookmark.
import { localDate, newId } from './rules.js';

const STORES = ['entries', 'queue', 'photos', 'meta', 'failed'];
const PULL_DAYS = 35;

export function memoryDb() {
  const m = Object.fromEntries(STORES.map(s => [s, new Map()]));
  return {
    async get(s, k) { return m[s].get(k) ?? null; },
    async put(s, v) { m[s].set(v.id, structuredClone(v)); },
    async getAll(s) { return [...m[s].values()].map(v => structuredClone(v)); },
    async delete(s, k) { m[s].delete(k); },
  };
}

export function idbDb(name = 'cibs-time') {
  const open = new Promise((res, rej) => {
    const r = indexedDB.open(name, 2);
    r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = async (s, mode, fn) => { const db = await open; return new Promise((res, rej) => { const t = db.transaction(s, mode); const q = fn(t.objectStore(s)); q.onsuccess = () => res(q.result ?? null); q.onerror = () => rej(q.error); }); };
  return {
    get: (s, k) => tx(s, 'readonly', o => o.get(k)),
    put: (s, v) => tx(s, 'readwrite', o => o.put(v)),
    getAll: (s) => tx(s, 'readonly', o => o.getAll()),
    delete: (s, k) => tx(s, 'readwrite', o => o.delete(k)),
  };
}

const ENTRY_COLS = ['id', 'worker_id', 'job_id', 'stage', 'started_at', 'ended_at', 'paused_min', 'pauses', 'break_min', 'note', 'source', 'created_by', 'edited_at', 'deleted'];
const pickCols = (e) => Object.fromEntries(ENTRY_COLS.filter(c => c in e).map(c => [c, e[c]]));
// supabase-js gives a PostgrestError with a code for a server refusal; a dead network gives a message and no code
export const isNetworkError = (err) => !err || !err.code;

export function supabaseRemote(sb) {
  return {
    async upsert(rows) { const { error } = await sb.from('tt_entries').upsert(rows.map(pickCols)); return { error }; },
    async pull(sinceIso, fromIso, workerId) {
      let q = sb.from('tt_entries').select('*').gt('updated_at', sinceIso).gte('started_at', fromIso).order('updated_at');
      if (workerId) q = q.eq('worker_id', workerId);
      const { data, error } = await q; return { data: data || [], error };
    },
    async fetchOne(id) { const { data, error } = await sb.from('tt_entries').select('*').eq('id', id).maybeSingle(); return { data, error }; },
    async uploadPhoto(path, blob) { const { error } = await sb.storage.from('tt-photos').upload(path, blob, { contentType: 'image/jpeg', upsert: true }); return { error }; },
    async insertPhoto(row) { const { error } = await sb.from('tt_entry_photos').upsert(row); return { error }; },
  };
}

export function createStore({ db, remote, workerId, all = false, now = () => new Date().toISOString() }) {
  const listeners = new Set();
  const fire = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
  const inRange = (e, from, to) => { const d = localDate(e.started_at); return d >= from && d <= to; };
  const version = (e) => e.edited_at || e.updated_at || '';

  async function put(entry) {
    const t = now();
    const e = { ...entry, edited_at: t, updated_at: t };
    await db.put('entries', e);
    await db.put('queue', { id: e.id, edited_at: t });      // the stamp says which version this queue item stands for
    await db.delete('failed', e.id);
    fire();
    return e;
  }
  async function get(id) { return db.get('entries', id); }
  async function list(from, to) {
    const es = await db.getAll('entries');
    return es.filter(e => !e.deleted && (all || e.worker_id === workerId) && inRange(e, from, to)).sort((a, b) => a.started_at.localeCompare(b.started_at));
  }
  async function listAll() { return (await db.getAll('entries')).filter(e => !e.deleted && (all || e.worker_id === workerId)); }
  async function running() { const es = await db.getAll('entries'); return es.filter(e => !e.deleted && !e.ended_at && (all || e.worker_id === workerId)); }
  async function pending() { return (await db.getAll('queue')).length + (await db.getAll('photos')).filter(p => !p.uploaded).length; }
  async function failed() { return db.getAll('failed'); }

  // remove a queue item only if it still stands for the version that was pushed (an edit during the push re-queues)
  async function dequeue(id, pushedStamp) {
    const q = await db.get('queue', id);
    if (q && q.edited_at === pushedStamp) await db.delete('queue', id);
  }
  async function pushQueue() {
    const q = await db.getAll('queue'); const rejected = [], failedRows = []; let pushed = 0;
    const rows = [];
    for (const x of q) { const e = await db.get('entries', x.id); if (e) rows.push({ row: e, stamp: x.edited_at }); else await db.delete('queue', x.id); }
    if (!rows.length) return { pushed, rejected, failed: failedRows, ok: true };
    const batch = await remote.upsert(rows.map(r => r.row));
    if (!batch.error) { for (const r of rows) await dequeue(r.row.id, r.stamp); return { pushed: rows.length, rejected, failed: failedRows, ok: true }; }
    if (isNetworkError(batch.error)) return { pushed, rejected, failed: failedRows, ok: false };
    for (const { row: r, stamp } of rows) {                 // a server refusal in the batch: find the rows it refuses
      const one = await remote.upsert([r]);
      if (!one.error) { await dequeue(r.id, stamp); pushed++; continue; }
      if (isNetworkError(one.error)) return { pushed, rejected, failed: failedRows, ok: false };
      if (/week approved/i.test(one.error.message || '')) {
        const { data, error } = await remote.fetchOne(r.id);
        if (error) return { pushed, rejected, failed: failedRows, ok: false };   // could not get the server copy, try again later
        if (data) await db.put('entries', data); else await db.delete('entries', r.id);
        await dequeue(r.id, stamp); rejected.push(r); continue;
      }
      await db.put('failed', { id: r.id, message: one.error.message || String(one.error.code), at: now(), entry: r });   // parked, shown to the user
      await dequeue(r.id, stamp); failedRows.push(r);
    }
    return { pushed, rejected, failed: failedRows, ok: true };
  }
  async function pushPhotos() {
    if (!remote.uploadPhoto) return;
    for (const p of (await db.getAll('photos')).filter(x => !x.uploaded)) {
      const up = await remote.uploadPhoto(p.path, p.blob); if (up.error) return;
      const ins = await remote.insertPhoto({ id: p.id, entry_id: p.entry_id, worker_id: p.worker_id, path: p.path, taken_at: p.taken_at }); if (ins.error) return;
      await db.put('photos', { ...p, uploaded: true });
    }
  }
  async function pull() {
    const meta = (await db.get('meta', 'pull')) || { id: 'pull', since: '1970-01-01T00:00:00Z' };
    const from = new Date(Date.parse(now()) - PULL_DAYS * 86400000).toISOString();
    const { data, error } = await remote.pull(meta.since, from, all ? null : workerId);
    if (error) return 0;
    let n = 0, since = meta.since;
    const queued = Object.fromEntries((await db.getAll('queue')).map(x => [x.id, x.edited_at]));
    for (const r of data) {
      const local = await db.get('entries', r.id);
      const newer = !local || version(r) > version(local);
      const same = local && version(r) === version(local);
      if (newer || same) {                                     // same version: take the server copy for its updated_at stamp
        await db.put('entries', r); n += newer ? 1 : 0;
        if (queued[r.id] && queued[r.id] <= version(r)) await db.delete('queue', r.id);
      }
      if (r.updated_at > since) since = r.updated_at;
    }
    await db.put('meta', { id: 'pull', since });
    return n;
  }
  async function sync() {
    const p = await pushQueue();
    await pushPhotos();
    const pulled = p.ok ? await pull() : 0;
    fire();
    return { pushed: p.pushed, pulled, rejected: p.rejected, failed: p.failed, offline: !p.ok };
  }
  async function putPhoto(entry, blob) {
    const id = newId();
    const p = { id, entry_id: entry.id, worker_id: entry.worker_id, path: `${entry.worker_id}/${entry.id}/${id}.jpg`, blob, taken_at: now(), uploaded: false };
    await db.put('photos', p); fire(); return p;
  }
  async function photos(entryId) { return (await db.getAll('photos')).filter(p => p.entry_id === entryId); }
  async function replaceAll(rows) { for (const r of rows) await db.put('entries', r); fire(); }

  return { put, get, list, listAll, running, pending, failed, sync, putPhoto, photos, replaceAll, onChange: (fn) => listeners.add(fn) };
}
