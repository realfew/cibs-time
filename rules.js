// CIBS Time rules: pay week, breaks, overtime, flags, CSV, sign-in derivation. Pure functions, no imports.
// Spec: docs/superpowers/specs/2026-10-27-cibs-time-design.md section 6.

export const STAGES = ['Foundations', 'Subfloor and deck', 'Yard precut and kitset', 'Walls', 'Roof', 'Linings and fit-out', 'Finishing', 'Travel and cartage', 'Other'];
export const TZ_OFFSET_MIN = -600; // Rarotonga, no daylight saving
const MS_MIN = 60000, MS_DAY = 86400000;
const BREAK_AFTER_MIN = 300, BREAK_MIN = 60, WEEK_HOURS = 40, LONG_DAY_MIN = 720, RUNNING_LIMIT_MIN = 16 * 60;

const r2 = (x) => Math.round(x * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const ymdOfMs = (ms) => new Date(ms + TZ_OFFSET_MIN * MS_MIN).toISOString().slice(0, 10);
const msOfYmd = (ymd) => Date.parse(ymd + 'T00:00:00Z');

export function localDate(iso) { return ymdOfMs(Date.parse(iso)); }
export function localTime(iso) { const d = new Date(Date.parse(iso) + TZ_OFFSET_MIN * MS_MIN); return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()); }
export function weekStart(ymd) {
  const ms = msOfYmd(ymd), dow = new Date(ms).getUTCDay(); // Thu = 4
  return ymdOfMs(ms - ((dow - 4 + 7) % 7) * MS_DAY - TZ_OFFSET_MIN * MS_MIN);
}
export function weekDays(ws) { const ms = msOfYmd(ws); return Array.from({ length: 7 }, (_, i) => new Date(ms + i * MS_DAY).toISOString().slice(0, 10)); }
export function addDays(ymd, n) { return new Date(msOfYmd(ymd) + n * MS_DAY).toISOString().slice(0, 10); }
export const isWeekend = (ymd) => [0, 6].includes(new Date(msOfYmd(ymd)).getUTCDay());

export function entryMinutes(e) {
  if (!e.ended_at) return 0;
  return Math.max(0, Math.round((Date.parse(e.ended_at) - Date.parse(e.started_at)) / MS_MIN) - (e.paused_min || 0));
}
const live = (es) => es.filter(e => !e.deleted);
const closed = (es) => live(es).filter(e => e.ended_at);

export function dayBreak(entries) {
  const es = closed(entries);
  const worked = es.reduce((s, e) => s + entryMinutes(e), 0);
  if (worked <= BREAK_AFTER_MIN) return { break_min: 0, entry_id: null };
  const paused = es.reduce((s, e) => s + (e.paused_min || 0), 0);
  const last = es.reduce((a, b) => (Date.parse(b.ended_at) >= Date.parse(a.ended_at) ? b : a));
  return { break_min: Math.max(0, BREAK_MIN - paused), entry_id: last.id };
}
const dayKey = (e) => e.worker_id + '|' + localDate(e.started_at);
export function applyBreaks(entries) {
  const groups = {};
  for (const e of live(entries)) (groups[dayKey(e)] ||= []).push(e);
  const brk = {};
  for (const es of Object.values(groups)) {
    let left = dayBreak(es).break_min;                       // taken off the last entry first, the rest carried back
    for (const e of closed(es).sort((a, b) => Date.parse(b.ended_at) - Date.parse(a.ended_at))) {
      if (left <= 0) break;
      const take = Math.min(left, entryMinutes(e)); if (take > 0) { brk[e.id] = take; left -= take; }
    }
  }
  return entries.map(e => ({ ...e, break_min: brk[e.id] || 0 }));
}
const inWeek = (es, ws) => { const days = new Set(weekDays(ws)); return live(es).filter(e => days.has(localDate(e.started_at))); };
const netMin = (e) => entryMinutes(e) - (e.break_min || 0);

export function weekTotals(entries, ws, holidays) {
  const es = inWeek(applyBreaks(entries), ws);
  const dayMin = {}, jobMin = {}; let total = 0, ph = 0;
  for (const e of es) {
    const m = netMin(e), d = localDate(e.started_at);
    dayMin[d] = (dayMin[d] || 0) + m; jobMin[e.job_id] = (jobMin[e.job_id] || 0) + m; total += m;
    if (holidays.has(d)) ph += m;
  }
  const plain = total - ph, ordinary = Math.min(WEEK_HOURS * 60, plain);
  const h = (m) => r2(m / 60);
  return {
    worked: h(total), ordinary: h(ordinary), overtime: h(plain - ordinary), public_holiday: h(ph),
    days: Object.fromEntries(Object.entries(dayMin).map(([d, m]) => [d, h(m)])),
    jobs: Object.fromEntries(Object.entries(jobMin).map(([j, m]) => [j, h(m)])),
  };
}

export function flags(entries, ws, holidays, nowIso) {
  const out = [], es = inWeek(applyBreaks(entries), ws), today = localDate(nowIso), nowMs = Date.parse(nowIso);
  const dayMin = {}, seen = new Set();
  for (const e of es) {
    const d = localDate(e.started_at); seen.add(d);
    if (isWeekend(d)) out.push({ type: 'weekend', date: d, entry_id: e.id });
    if (holidays.has(d)) out.push({ type: 'public_holiday', date: d, entry_id: e.id });
    if (e.ended_at && localDate(e.ended_at) !== d) out.push({ type: 'midnight', date: d, entry_id: e.id });
    if (!e.ended_at && nowMs - Date.parse(e.started_at) >= RUNNING_LIMIT_MIN * MS_MIN) out.push({ type: 'running_16h', date: d, entry_id: e.id });
    dayMin[d] = (dayMin[d] || 0) + netMin(e);
  }
  for (const [d, m] of Object.entries(dayMin)) if (m > LONG_DAY_MIN) out.push({ type: 'over_12h', date: d });
  const byDay = {};                                           // overlapping entries on a day: flag the later one
  for (const e of es.filter(x => x.ended_at).sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const d = localDate(e.started_at), prev = byDay[d];
    if (prev && Date.parse(e.started_at) < Date.parse(prev.ended_at)) out.push({ type: 'overlap', date: d, entry_id: e.id });
    if (!prev || e.ended_at > prev.ended_at) byDay[d] = e;
  }
  for (const d of weekDays(ws)) if (!isWeekend(d) && d < today && !seen.has(d) && !holidays.has(d)) out.push({ type: 'missing_day', date: d });
  return out;
}

const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s;                          // never let Excel run a note as a formula
  return /[",\r\n']/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const csv = (header, rows, pick) => [header.join(','), ...rows.map(r => pick(r).map(csvCell).join(','))].join('\r\n') + '\r\n';
const h2 = (x) => Number(x || 0).toFixed(2);
export function payrollCsv(rows) {
  return csv(['worker', 'week_start', 'week_end', 'worked_h', 'ordinary_h', 'overtime_h', 'public_holiday_h', 'approved', 'approved_at'], rows,
    r => [r.worker, r.week_start, r.week_end, h2(r.worked_h), h2(r.ordinary_h), h2(r.overtime_h), h2(r.public_holiday_h), r.approved ? 'yes' : 'no', r.approved_at || '']);
}
export function jobsCsv(rows) {
  return csv(['worker', 'date', 'job_number', 'job_name', 'stage', 'from', 'to', 'paused_min', 'break_min', 'worked_h', 'note'], rows,
    r => [r.worker, r.date, r.job_number, r.job_name, r.stage, r.from, r.to, r.paused_min, r.break_min, h2(r.worked_h), r.note]);
}

export function slugify(name) { return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
export function authEmail(slug) { return slug + '@crew.cibs.co.ck'; }
export function authPassword(slug, pin) { return 'cibs-' + pin + '-' + slug; }

// ---- timer helpers (Task 5): pauses = [[startIso, endIso|null], ...]; paused_min is set from them on stop
export const newId = () => (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
const uuid = newId;
const pausedMs = (e, nowIso) => (e.pauses || []).reduce((s, [a, b]) => s + (Date.parse(b || nowIso) - Date.parse(a)), 0);
export function startEntry(workerId, jobId, stage, nowIso, source = 'timer', createdBy = workerId) {
  return { id: uuid(), worker_id: workerId, job_id: jobId, stage, started_at: nowIso, ended_at: null, paused_min: 0, pauses: [], break_min: 0, note: '', source, created_by: createdBy, deleted: false };
}
export const isPaused = (e) => !!(e.pauses || []).length && e.pauses[e.pauses.length - 1][1] == null;
export function pauseEntry(e, nowIso) { return isPaused(e) ? e : { ...e, pauses: [...(e.pauses || []), [nowIso, null]] }; }
export function resumeEntry(e, nowIso) {
  if (!isPaused(e)) return e;
  const p = e.pauses.slice(0, -1); p.push([e.pauses[e.pauses.length - 1][0], nowIso]);
  return { ...e, pauses: p };
}
export function stopEntry(e, nowIso) {
  const r = resumeEntry(e, nowIso);
  return { ...r, ended_at: nowIso, paused_min: Math.round(pausedMs(r, nowIso) / MS_MIN) };
}
const hmm = (ms) => { const m = Math.max(0, Math.round(ms / MS_MIN)); return Math.floor(m / 60) + ':' + pad(m % 60); };
export function elapsedText(e, nowIso) { return hmm(Date.parse(e.ended_at || nowIso) - Date.parse(e.started_at) - pausedMs(e, nowIso)); }
export function pausedText(e, nowIso) { return hmm(pausedMs(e, nowIso)); }

// ---- past time (Task 6): from/to as HH:MM Rarotonga on a date, or hours alone from 08:00; from/to win
export function manualEntry({ workerId, jobId, stage, date, from, to, hours, note = '', createdBy = workerId }) {
  const at = (hhmm) => new Date(Date.parse(`${date}T${hhmm}:00-10:00`)).toISOString();
  let started_at, ended_at;
  if (from && to) { started_at = at(from); ended_at = at(to); }
  else { started_at = at('08:00'); ended_at = new Date(Date.parse(started_at) + Math.round((Number(hours) || 0) * 60) * MS_MIN).toISOString(); }
  return { ...startEntry(workerId, jobId, stage, started_at, 'manual', createdBy), ended_at, note };
}

// ---- supervisor Now screen (Task 8): the green bar "N on site since hh:mm"
export function siteBar(entries, nowIso) {
  const run = entries.filter(e => !e.deleted && !e.ended_at);
  if (!run.length) return null;
  const first = run.reduce((a, b) => (a.started_at < b.started_at ? a : b));
  return { count: run.length, since: localTime(first.started_at) };
}

// ---- supervisor week export (Task 9)
export function payrollRows(workers, entries, ws, holidays, weeks) {
  const we = weekDays(ws)[6];
  return workers.map(w => {
    const t = weekTotals(entries.filter(e => e.worker_id === w.id), ws, holidays), wk = (weeks && weeks[w.id] && weeks[w.id][ws]) || null;
    return { worker: w.name, week_start: ws, week_end: we, worked_h: t.worked, ordinary_h: t.ordinary, overtime_h: t.overtime, public_holiday_h: t.public_holiday,
      approved: !!wk && wk.status === 'approved', approved_at: wk && wk.status === 'approved' ? (wk.approved_at || '') : '' };
  });
}
export function jobRows(workers, jobs, entries, ws) {
  const byW = Object.fromEntries(workers.map(w => [w.id, w])), byJ = Object.fromEntries(jobs.map(j => [j.id, j]));
  const es = inWeek(applyBreaks(entries), ws).filter(e => e.ended_at);
  es.sort((a, b) => (byW[a.worker_id]?.name || '').localeCompare(byW[b.worker_id]?.name || '') || a.started_at.localeCompare(b.started_at));
  return es.map(e => ({ worker: byW[e.worker_id]?.name || e.worker_id, date: localDate(e.started_at), job_number: byJ[e.job_id]?.number ?? '', job_name: byJ[e.job_id]?.name || '', stage: e.stage,
    from: localTime(e.started_at), to: localTime(e.ended_at), paused_min: e.paused_min || 0, break_min: e.break_min || 0, worked_h: r2(netMin(e) / 60), note: e.note || '' }));
}

// ---- Jobs screen (Task 10): logged hours per stage by the worker's trade against the quoted hours
export function stageUsage(jobStages, entries, workersById) {
  const rows = {};
  for (const s of jobStages) rows[s.stage] = { stage: s.stage, quoted_builder_h: Number(s.quoted_builder_h) || 0, quoted_labourer_h: Number(s.quoted_labourer_h) || 0, logged_builder_h: 0, logged_labourer_h: 0 };
  for (const e of applyBreaks(entries)) {
    if (e.deleted || !e.ended_at) continue;
    const r = rows[e.stage] ||= { stage: e.stage, quoted_builder_h: 0, quoted_labourer_h: 0, logged_builder_h: 0, logged_labourer_h: 0 };
    const trade = (workersById[e.worker_id] || {}).trade === 'labourer' ? 'labourer' : 'builder';
    r['logged_' + trade + '_h'] += netMin(e) / 60;
  }
  return STAGES.filter(s => rows[s]).map(s => { const r = rows[s]; r.logged_builder_h = r2(r.logged_builder_h); r.logged_labourer_h = r2(r.logged_labourer_h);
    r.remaining_builder_h = r2(r.quoted_builder_h - r.logged_builder_h); r.remaining_labourer_h = r2(r.quoted_labourer_h - r.logged_labourer_h);
    r.over = (r.quoted_builder_h > 0 && r.logged_builder_h > r.quoted_builder_h) || (r.quoted_labourer_h > 0 && r.logged_labourer_h > r.quoted_labourer_h); return r; });
}
