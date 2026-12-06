// CIBS Time daywork store: reports live on the phone first (IndexedDB), a queue pushes them to Supabase, pulls merge by newer edited_at.
// createDayworkStore({db, remote, workerId, supervisor, now}); db from idbDb('cibs-daywork') in the browser or memoryDb() in tests;
// remote from supabaseDayworkRemote(sb). Spec: docs/superpowers/specs/2026-11-16-daywork-report-design.md sections 5.1, 5.5, 5.6.
// A report is one object with its lines array. recorder_name comes from the server join and is never sent.
// Sync order per report (the database triggers need it): report row while draft or sent, its lines, its photos, and only then
// the signed state. Signing is a go-ahead (spec 2026-12-05): it freezes the header and the signature, the lines stay open
// until Work finished ('done'). A report the server holds as done, invoiced or void is never pushed again; on pull the
// server copy wins. A signature on the server wins over a copy here that is unsigned or signed another way.
// Queue item pre_state: 'draft' / 'sent' = the signature (or the void) exists only on this phone and the server still holds
// that state; 'signed' = the signature is on the server and this is an update of an open signed report; null = unsigned.
// Prices never reach this store: lines keep quantities only, tt_daywork_prices is priced online by the supervisor.
// A number another report already holds (unique violation 23505 on push): a report the server does not hold yet takes the
// next free number and goes up again; one signed here keeps the number it was signed as in its description.
import { newId } from './rules.js';
import { isNetworkError } from './store.js';
import { isLocked, headerOpen } from './daywork.js';

const REPORT_COLS = ['id', 'number', 'job_id', 'recorded_by', 'work_date', 'asked_by', 'description', 'state',
  'sign_method', 'signed_name', 'signed_at', 'signature_path', 'edited_at', 'deleted'];   // never the token columns
const LINE_COLS = ['id', 'daywork_id', 'kind', 'worker_id', 'name', 'trade', 'code', 'description', 'qty', 'unit', 'sort'];
const SIGN_COLS = ['sign_method', 'signed_name', 'signed_at', 'signature_path'];
const SIGN_ON_PHONE = ['phone', 'paper'];                   // 'link' is set only by the server's approve function
const pick = (cols, o) => Object.fromEntries(cols.filter(c => c in o).map(c => [c, o[c]]));
const reportRow = (r) => pick(REPORT_COLS, r);
const lineRows = (r) => (r.lines || []).map((l, i) => ({ ...pick(LINE_COLS, l), daywork_id: r.id, sort: i }));
// what the phone keeps: report columns, quantity-only lines, the recorder's name and the server stamp
// signed_view: what the client signed (the server's record once pulled; until then the line ids the phone noted at signing)
const keep = (r) => ({ ...reportRow(r), recorder_name: r.recorder_name || '', lines: lineRows(r),
  ...(r.signed_view ? { signed_view: r.signed_view } : {}),
  ...(r.updated_at ? { updated_at: r.updated_at } : {}), ...(r.created_at ? { created_at: r.created_at } : {}) });
const bare = (r) => { const { signed_view, ...k } = keep(r); return { ...k, edited_at: 0, updated_at: 0 }; };
const sameContent = (a, b) => JSON.stringify(bare(a)) === JSON.stringify(bare(b));
const sameLines = (a, b) => JSON.stringify(lineRows(a)) === JSON.stringify(lineRows(b));
// the same locked state and the same signing: state, method, signer, image and the moment of signing. The moment is
// compared as a time, not as text (the phone writes ...123Z, the server answers ...123+00:00), and columns only the
// server holds (created_at) do not count.
const sameSignature = (a, b) => ['sign_method', 'signed_name', 'signature_path'].every(k => (a[k] ?? null) === (b[k] ?? null))
  && (Date.parse(a.signed_at) || 0) === (Date.parse(b.signed_at) || 0);
const sameSigning = (a, b) => a.state === b.state && sameSignature(a, b);
// what the go-ahead froze: the header and the signature (the lines and the state stay open)
const FROZEN = ['number', 'job_id', 'recorded_by', 'work_date', 'asked_by', 'description', 'deleted'];
const sameHeader = (a, b) => FROZEN.every(k => (a[k] ?? null) === (b[k] ?? null)) && sameSignature(a, b);
const sigHere = (pre) => pre === 'draft' || pre === 'sent';
const extOf = (blob) => ({ 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' })[blob?.type] || 'jpg';
// supabase-js storage errors carry an HTTP status but no code, so isNetworkError would read a refusal as offline.
// A 4xx refusal gets the status as its code (parked); an object already there counts as uploaded; 408, 429, 5xx and
// fetch failures keep no code (retried on the next sync). So do 401 and 403: the storage answers them when the sign-in
// has expired and its refresh did not get through on a weak signal, and the next sync has a fresh one.
const RETRY_STATUS = ['401', '403', '408', '429'];
function storageError(err) {
  if (!err) return null;
  const status = String(err.statusCode || err.status || '');
  if (status === '409' || /already exists|duplicate/i.test(err.message || '')) return null;
  if (/^4\d\d$/.test(status) && !RETRY_STATUS.includes(status)) return { message: err.message || `refused (${status})`, code: status };
  return { message: err.message || 'network' };
}
// the image a signing stands on: the signature drawn on the phone, or for a paper signing the photo of the signed sheet
const signingImage = (r, p) => !!r && ['signed', 'done'].includes(r.state) && p.daywork_id === r.id
  && (p.path === r.signature_path || (r.sign_method === 'paper' && !!p.is_paper_copy));

// the unique index on tt_daywork.number refused the row (the token columns are never sent, the id conflict is the upsert)
const numberTaken = (err) => !!err && String(err.code) === '23505' && !/token|pkey/i.test(`${err.message || ''} ${err.details || ''}`);
const nextNumber = (number) => { const m = /^(.*?)(\d+)$/.exec(String(number)); return m ? m[1] + (Number(m[2]) + 1) : `${number}-2`; };
const SIGNED_AS = /\(signed as [^)]+\)$/;
const RENUMBER_TRIES = 25;

const fromServer = ({ recorder, lines, ...r }) => ({ ...r, recorder_name: recorder?.name || '', lines: (lines || []).sort((a, b) => a.sort - b.sort) });

export function supabaseDayworkRemote(sb) {
  const SELECT = [...REPORT_COLS, 'signed_view', 'created_at', 'updated_at'].join(',') + `,lines:tt_daywork_lines(${LINE_COLS.join(',')}),recorder:tt_workers!recorded_by(name)`;
  return {
    // the row comes back only when it was written: the trigger skips an older edited_at silently (no row, no error)
    async upsertReport(r) { const { data, error } = await sb.from('tt_daywork').upsert(reportRow(r)).select('id,state,edited_at'); return { data: data || [], error }; },
    // the whole server copy of one report, as the pull returns it (used when a push is refused or skipped)
    async fetchReport(id) { const { data, error } = await sb.from('tt_daywork').select(SELECT).eq('id', id).maybeSingle(); return { data: data ? fromServer(data) : null, error }; },
    // upsert first, then delete the lines that are gone, so the server never holds a report with no lines in between
    async replaceLines(reportId, lines) {
      const rows = lines.map(l => ({ ...pick(LINE_COLS, l), daywork_id: reportId }));
      if (rows.length) { const { error } = await sb.from('tt_daywork_lines').upsert(rows); if (error) return { error }; }
      let q = sb.from('tt_daywork_lines').delete().eq('daywork_id', reportId);
      if (rows.length) q = q.not('id', 'in', `(${rows.map(l => l.id).join(',')})`);
      const { error } = await q; return { error };
    },
    async pullReports(sinceIso, workerId) {
      let q = sb.from('tt_daywork').select(SELECT).gt('updated_at', sinceIso).order('updated_at');
      if (workerId) q = q.eq('recorded_by', workerId);
      const { data, error } = await q;
      return { data: (data || []).map(fromServer), error };
    },
    async uploadPhoto(path, blob) {
      const { error } = await sb.storage.from('tt-daywork').upload(path, blob, { contentType: blob?.type || 'image/jpeg', upsert: false });
      return { error: storageError(error) };
    },
    async insertPhoto(row) { const { error } = await sb.from('tt_daywork_photos').upsert(row); return { error }; },
  };
}

export function createDayworkStore({ db, remote, workerId, supervisor = false, now = () => new Date().toISOString() }) {
  const listeners = new Set();
  const fire = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
  const version = (r) => r.edited_at || r.updated_at || '';
  const visible = (r) => !r.deleted && (supervisor || r.recorded_by === workerId);

  // save a report on the phone and queue it. A report already locked here (done, invoiced, void) never changes again, and
  // a signed one keeps its header and signature (lines, Work finished and the supervisor's void stay possible), unless the
  // server refused it (parked in failed): then it can be saved again, for example signed again.
  // A worker signs on the phone or on paper only and finishes only a signed report (the database refuses the rest).
  async function put(report) {
    const prev = await db.get('entries', report.id), parked = await db.get('failed', report.id);
    if (prev && isLocked(prev) && !parked) { if (sameContent(prev, report)) return prev; throw new Error('locked'); }
    if (prev && prev.state === 'signed' && !parked && (headerOpen(report) || !sameHeader(prev, report))) throw new Error('locked');
    if (!supervisor && (['invoiced', 'void'].includes(report.state) || (report.state === 'signed' && !SIGN_ON_PHONE.includes(report.sign_method) && !(prev && prev.state === 'signed'))
      || (report.state === 'done' && !parked && !(prev && ['signed', 'done'].includes(prev.state))))) throw new Error('state');
    if (report.state === 'done' && !(report.lines || []).length) throw new Error('no lines');
    const t = now();
    const r = { ...keep(report), edited_at: t, updated_at: t };
    const q = await db.get('queue', r.id);
    // where the server stands: a report signed (or voided) here goes up first in the state it had before, then signed
    let pre_state = null;
    if (!headerOpen(r)) {
      if (!prev || headerOpen(prev)) pre_state = prev ? prev.state : 'draft';
      else pre_state = q ? (q.pre_state || 'signed') : (parked ? (parked.pre_state || 'draft') : 'signed');
    }
    await db.put('entries', r);
    await db.put('queue', { id: r.id, edited_at: t, pre_state });
    await db.delete('failed', r.id);
    fire();
    return r;
  }
  async function get(id) { return db.get('entries', id); }
  async function list() {
    return (await db.getAll('entries')).filter(visible)
      .sort((a, b) => (b.work_date || '').localeCompare(a.work_date || '') || (b.number || '').localeCompare(a.number || ''));
  }
  async function pending() { return (await db.getAll('queue')).length + (await db.getAll('photos')).filter(p => !p.uploaded && !p.failed).length; }
  async function failed() { return db.getAll('failed'); }
  async function photos(reportId) { return (await db.getAll('photos')).filter(p => p.daywork_id === reportId); }

  async function dequeue(id, stamp) { const q = await db.get('queue', id); if (q && q.edited_at === stamp) await db.delete('queue', id); }

  // upload the photos that pass the filter. A photo the server refuses for good is parked (listed in failed, not retried)
  // and the rest go on; a network error stops and is returned. With signing (the report being pushed as signed), a refusal
  // of the image its signing stands on is returned too and the image stays as it is: the signed state must not go up
  // without it. The caller parks the report with its signed copy, and sending that copy again tries the image again.
  async function pushPhotos(filter, signing = null) {
    for (const p of (await db.getAll('photos')).filter(x => !x.uploaded && !x.failed && filter(x))) {
      const up = await remote.uploadPhoto(p.path, p.blob);
      let err = up.error;
      if (!err && remote.insertPhoto) {
        err = (await remote.insertPhoto({ id: p.id, daywork_id: p.daywork_id, path: p.path, taken_at: p.taken_at, is_paper_copy: p.is_paper_copy })).error;
      }
      if (err && isNetworkError(err)) return err;
      if (err && signingImage(signing, p)) {
        return { code: err.code, message: `The ${p.is_paper_copy ? 'photo of the signed sheet' : 'signature image'} was refused: ${err.message || err.code}` };
      }
      if (err) {
        await db.put('photos', { ...p, failed: true });
        await db.put('failed', { id: p.id, photo: true, daywork_id: p.daywork_id, path: p.path, message: err.message || String(err.code), at: now() });
        continue;
      }
      await db.put('photos', { ...p, uploaded: true });
    }
    return null;
  }

  // the database trigger skips an upsert older than the server copy without an error: no row comes back
  const SKIPPED = { message: 'skipped' };
  async function upsert(row) {
    const { data, error } = await remote.upsertReport(row);
    if (error) return error;
    return Array.isArray(data) && data.length === 0 ? SKIPPED : null;
  }
  // one report: the steps in the order the database needs. Returns null when done, SKIPPED, or the first error.
  //   draft, sent:                     row, lines, photos
  //   signed, signature only here:     row as it was before (no signature), lines, photos, signed row
  //   signed, signature on the server: signed row (its header unchanged), lines, photos
  //   done:                            as signed, then the done row (the lines must be up before they lock)
  //   void by the supervisor:          from a signed report on the server the void row alone; else as it was, lines, photos, void row
  async function pushReport(r, preState) {
    const here = sigHere(preState);
    const before = () => upsert(reportRow({ ...r, state: here ? preState : 'draft', ...Object.fromEntries(SIGN_COLS.map(c => [c, null])) }));
    const row = (x) => () => upsert(reportRow(x));
    const lines = async () => (await remote.replaceLines(r.id, lineRows(r))).error;
    const photos = (signing) => () => pushPhotos(p => p.daywork_id === r.id, signing);
    const asSigned = { ...r, state: 'signed' };
    let steps;
    if (headerOpen(r)) steps = [row(r), lines, photos(null)];
    else if (r.state === 'signed') steps = here ? [before, lines, photos(r), row(r)] : [row(r), lines, photos(null)];
    else if (r.state === 'done') steps = here ? [before, lines, photos(asSigned), row(asSigned), row(r)] : [row(asSigned), lines, photos(null), row(r)];
    else steps = preState === 'signed' ? [row(r)] : [before, lines, photos(null), row(r)];
    for (const step of steps) { const err = await step(); if (err) return err; }
    return null;
  }

  // the server copy replaces the local one; once the server holds it locked a parked copy no longer unlocks put/putPhoto
  async function takeServer(raw) {
    const s = keep(raw);
    await db.put('entries', s);
    if (isLocked(s)) { await db.delete('failed', s.id); await db.delete('queue', s.id); }
  }
  async function park(r, x, message, res) {   // kept with its signature in failed, shown to the user, never pushed again by itself
    await db.put('failed', { id: r.id, message, at: now(), report: r, pre_state: x.pre_state || null });
    await dequeue(r.id, x.edited_at); res.failed.push(r);
  }
  // Another report holds this number: two workers with the same tag, or one worker on a second or cleared phone before its
  // first pull. A report the server does not hold yet takes the next free number (the phone knows only its own, so it may
  // take more than one try) and goes up again: an unsigned one silently, one signed here with the number it was signed as
  // added to its description, so the signed sheet stays traceable. A report the server already holds is never renumbered.
  // Returns { r, err } to go on with, { offline } or { stale } (edited meanwhile: that version is pushed on the next sync).
  async function renumber(r, x, err, res) {
    const { data, error } = await remote.fetchReport(r.id);
    if (error) return { offline: true };
    if (data) return { r, err };
    const from = r.number, signed = ['signed', 'done'].includes(r.state);
    for (let i = 0; i < RENUMBER_TRIES && numberTaken(err); i++) {
      const cur = await db.get('entries', r.id);
      if (!cur || cur.edited_at !== r.edited_at) return { stale: true };
      const held = new Set([...(await db.getAll('entries')).map(e => e.number), ...(await db.getAll('failed')).map(f => f.report?.number)]);
      let number = nextNumber(r.number); while (held.has(number)) number = nextNumber(number);
      const note = signed && !SIGNED_AS.test(r.description || '') ? [r.description, `(signed as ${from})`].filter(Boolean).join(' ') : r.description;
      r = { ...r, number, description: note };
      await db.put('entries', r);
      err = await pushReport(r, x.pre_state);
    }
    if (r.number !== from) res.renumbered.push({ id: r.id, from, to: r.number, signed });
    return { r, err };
  }
  async function pushQueue() {
    const res = { pushed: 0, rejected: [], failed: [], renumbered: [], ok: true };
    for (const x of await db.getAll('queue')) {
      let r = await db.get('entries', x.id);
      if (!r) { await db.delete('queue', x.id); continue; }
      let err = await pushReport(r, x.pre_state);
      if (numberTaken(err)) {
        const out = await renumber(r, x, err, res);
        if (out.offline) { res.ok = false; return res; }
        if (out.stale) continue;
        r = out.r; err = out.err;
      }
      if (!err) { await dequeue(r.id, x.edited_at); res.pushed++; continue; }
      if (err !== SKIPPED && isNetworkError(err)) { res.ok = false; return res; }
      // skipped or refused: ask the server what it holds (a worker gets the update policy error 42501 and a supervisor
      // "report locked" when the server holds it locked). The server copy is taken here, never left to the pull,
      // whose bookmark may already be past that row.
      const { data, error } = await remote.fetchReport(r.id);
      if (error) { res.ok = false; return res; }                // could not tell, try again on the next sync
      if (data && isLocked(data)) {
        // done, invoiced or void on the server: never push it again, the server copy wins. Only the very copy the server
        // holds counts as pushed (its answer was lost); any other copy is reported as rejected, so the user is told
        await dequeue(r.id, x.edited_at);
        if (isLocked(r) && sameSigning(r, data)) res.pushed++; else res.rejected.push(r);
        await takeServer(data);
        continue;
      }
      if (data && data.state === 'signed') {
        const here = sigHere(x.pre_state);
        if (headerOpen(r) || (here && !sameSignature(r, data))) {
          // the server holds a signature this copy does not carry (unsigned here, or signed here another way, for example
          // approved by link meanwhile): the server copy wins and the user is told this one was dropped
          await dequeue(r.id, x.edited_at); res.rejected.push(r);
          await takeServer(data); await db.delete('failed', r.id);
          continue;
        }
        if (here) {
          // our own signature is on the server already (the answer to that push was lost)
          if (r.state === 'signed' && sameLines(r, data)) { await dequeue(r.id, x.edited_at); res.pushed++; await takeServer(data); continue; }
          // lines changed since, or Work finished is waiting: go on as an update of the signed report
          const q = await db.get('queue', r.id);
          if (q && q.edited_at === x.edited_at) await db.put('queue', { ...q, pre_state: 'signed' });
          err = await pushReport(r, 'signed');
          if (!err) { await dequeue(r.id, x.edited_at); res.pushed++; continue; }
          if (err !== SKIPPED && isNetworkError(err)) { res.ok = false; return res; }
        }
        if (err === SKIPPED) {                                  // a newer copy of the signed report is on the server: this one gives way
          await dequeue(r.id, x.edited_at); res.rejected.push(r);
          await takeServer(data);
          continue;
        }
      }
      if (err === SKIPPED && headerOpen(r)) {                   // a newer server draft: the local draft gives way to it
        await dequeue(r.id, x.edited_at); res.rejected.push(r);
        if (data) await takeServer(data);
        continue;
      }
      // parked: a report signed or finished here keeps that copy in failed and the phone shows the server copy (if any)
      await park(r, x, err === SKIPPED ? 'A newer copy of this report is on the server. Check it and sign again.' : (err.message || String(err.code)), res);
      if (!headerOpen(r) && data) await takeServer(data);
    }
    return res;
  }

  async function pull() {
    const meta = (await db.get('meta', 'pull')) || { id: 'pull', since: '1970-01-01T00:00:00Z' };
    const { data, error } = await remote.pullReports(meta.since, supervisor ? null : workerId);
    if (error) return 0;
    let n = 0, since = meta.since;
    for (const raw of data) {
      const r = keep(raw), local = await db.get('entries', r.id), q = await db.get('queue', r.id);
      const merge = async () => {                             // two open copies: the newer one stays
        const newer = !local || version(r) > version(local);
        if (newer || version(r) === version(local)) {        // same version: take the server copy for its updated_at stamp
          await db.put('entries', r); n += newer ? 1 : 0;
          if (q && q.edited_at <= version(r)) await db.delete('queue', r.id);
        }
      };
      const serverWins = async () => {
        if (!local || !sameContent(local, r) || local.updated_at !== r.updated_at) { await db.put('entries', r); n++; }
        if (q) await db.delete('queue', r.id);
        await db.delete('failed', r.id);                      // a parked copy must no longer unlock put/putPhoto
      };
      // a state this phone holds but the server never took (refused or skipped): the server copy comes back and the local
      // copy stays in failed so it can be shown and sent again
      const lost = async (message, pre_state) => {
        if (!(await db.get('failed', r.id))) await db.put('failed', { id: r.id, message, at: now(), report: local, pre_state });
        await db.put('entries', r); n++;
      };
      if (isLocked(r)) await serverWins();                    // done, invoiced or void on the server always wins
      else if (r.state === 'signed') {
        if (!local || headerOpen(local)) await serverWins();  // a signature on the server wins over an unsigned copy here
        else if (q) { if (local.state === 'signed' && !sigHere(q.pre_state)) await merge(); }   // else it waits for its push
        else if (!isLocked(local)) await merge();
        else if ((Date.parse(version(r)) || 0) > (Date.parse(version(local)) || 0)) { await db.put('entries', r); n++; }   // reopened by the supervisor (compared as times: the server writes its stamps another way)
        else await lost('Finished here but not on the server. Check it and tap Work finished again.', 'signed');
      } else if (local && !headerOpen(local)) {
        // signed (or finished, voided) here against a server draft: while queued it waits for its push
        if (!q) await lost('Signed here but not on the server. Check it and sign again.', null);
      } else await merge();
      if (r.updated_at > since) since = r.updated_at;
    }
    await db.put('meta', { id: 'pull', since });
    return n;
  }

  async function sync() {
    const p = await pushQueue();
    if (p.ok) {                                               // photos of reports already on the server; a stuck one stays pending
      const queued = new Set((await db.getAll('queue')).map(x => x.id)), parked = new Set((await db.getAll('failed')).map(x => x.id));
      await pushPhotos(x => !queued.has(x.daywork_id) && !parked.has(x.daywork_id));   // and never holds up the pull
    }
    const pulled = p.ok ? await pull() : 0;
    fire();
    return { pushed: p.pushed, pulled, rejected: p.rejected, failed: p.failed, renumbered: p.renumbered, offline: !p.ok };
  }

  // a photo of the work or of the signed paper copy; open while the work runs, refused once the report is finished
  async function putPhoto(report, blob, isPaperCopy = false) {
    const local = await db.get('entries', report.id);
    if (local && isLocked(local) && !(await db.get('queue', report.id)) && !(await db.get('failed', report.id))) throw new Error('locked');
    const id = newId();
    const p = { id, daywork_id: report.id, path: `${report.id}/${id}.${extOf(blob)}`, blob, taken_at: now(), is_paper_copy: !!isPaperCopy, uploaded: false };
    await db.put('photos', p); fire(); return p;
  }

  return { put, get, list, pending, failed, photos, sync, putPhoto, onChange: (fn) => listeners.add(fn) };
}
