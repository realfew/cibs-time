// CIBS Time daywork rules: report numbers, lines, the quantities view, pricing, totals, Qontro invoice CSV. Pure functions.
// Spec: docs/superpowers/specs/2026-11-16-daywork-report-design.md section 5. Rates and markups always come in as settings.
// Sign first (docs/superpowers/specs/2026-12-05-daywork-sign-first-design.md): the client's signature is a go-ahead. It
// freezes the header; the lines stay open while the work runs, until Work finished ('done') locks them.
import { newId, localDate } from './rules.js';

export const KINDS = ['crew', 'sub', 'material', 'plant'];
export const STATES = ['draft', 'sent', 'signed', 'done', 'invoiced', 'void'];
const LOCKED = ['done', 'invoiced', 'void'];             // nothing changes any more
const LINES_OPEN = ['draft', 'sent', 'signed'];
const HEADER_OPEN = ['draft', 'sent'];
// what the client signs, on the phone, the approve page and the paper sheet. No figure in it: rates stay with the supervisor.
export const GO_AHEAD_TEXT = "I ask CIBS to carry out this extra work. It is charged on a daywork basis: the hours, materials and plant recorded on this report as the work is done, at CIBS's daywork rates.";

// to the cent, half cents up: a product that is an exact half cent in decimal can sit just under it in binary and would
// round down, so the cents are first rounded to 4 places
const r2 = (x) => Math.round(Number((x * 100).toFixed(4))) / 100;
const num = (x) => Number(x) || 0;

export function initials(name) {
  return String(name || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
}
// The tag of one worker in report numbers, different for every worker in allNames (the names of tt_worker_names):
// the initials, or when another worker has the same initials the first 2, 3, ... letters of the first name, as far as it
// takes to differ from every other worker's letters of that length and from their initials. Workers the letters cannot
// tell apart (same first name and initials) get the whole first name plus a digit, in the order of their names.
// Two workers with exactly the same name get the same tag (a name alone cannot tell them apart; tt_workers.slug is unique).
const cleanName = (name) => String(name || '').trim().replace(/\s+/g, ' ').toUpperCase();
const firstName = (clean) => (clean.split(' ')[0] || '').replace(/[^\p{L}\p{N}]/gu, '');
export function workerTag(name, allNames = []) {
  const me = cleanName(name), others = (allNames || []).map(cleanName).filter(Boolean);
  const self = others.indexOf(me); if (self >= 0) others.splice(self, 1);          // the list may hold the worker too
  const own = initials(me), otherInitials = others.map(initials);
  if (!otherInitials.includes(own)) return own;
  const first = firstName(me), firsts = others.map(firstName);
  for (let n = 2, max = Math.max(first.length, ...firsts.map(f => f.length)); n <= max; n++) {
    const tag = first.slice(0, n);
    if (tag && !otherInitials.includes(tag) && !firsts.some(f => f.slice(0, n) === tag)) return tag;
  }
  const same = [...new Set([me, ...others].filter(x => firstName(x) === first))].sort();
  return first + (same.indexOf(me) + 1);
}
// tag: the worker's tag from workerTag; without it the initials of the recorder's name
export function reportNumber(jobNumber, ymd, recorderName, existing, tag) {
  const prefix = `${jobNumber}-${ymd.slice(2).replace(/-/g, '')}-${tag || initials(recorderName)}`;
  const used = existing.filter(n => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length))).map(n => Number(n.slice(prefix.length)));
  return prefix + (Math.max(0, ...used) + 1);
}
export function newReport({ jobId, jobNumber, recordedBy, recorderName, date, askedBy = '', description = '', existing = [], tag }) {
  const nowIso = new Date().toISOString(), workDate = date || localDate(nowIso);
  return { id: newId(), number: reportNumber(jobNumber, workDate, recorderName, existing, tag), job_id: jobId, recorded_by: recordedBy, recorder_name: recorderName,
    work_date: workDate, asked_by: askedBy, description, state: 'draft', lines: [], edited_at: nowIso, deleted: false };
}

export const isLocked = (report) => LOCKED.includes(report.state);
export const linesOpen = (report) => LINES_OPEN.includes(report.state);
export const headerOpen = (report) => HEADER_OPEN.includes(report.state);
// the go-ahead can be signed as soon as the report says what is asked for; lines are optional
export const canSign = (report) => headerOpen(report) && !report.deleted && String(report.description || '').trim() !== '';
export const canFinish = (report) => report.state === 'signed' && !report.deleted && (report.lines || []).length > 0;
export function finishReport(report) {
  if (report.state !== 'signed') throw new Error('not signed');
  if (!(report.lines || []).length) throw new Error('no lines');
  return { ...report, state: 'done', edited_at: new Date().toISOString() };
}
// a line recorded after the client signed: its id is not among the lines the signing saw (signed_view.line_ids).
// Without that record (an older report, or not signed) nothing is tagged.
export function addedAfterGoAhead(report, line) {
  const ids = report.signed_view && Array.isArray(report.signed_view.line_ids) ? report.signed_view.line_ids : null;
  return !!ids && !headerOpen(report) && !ids.includes(line.id);
}
const unlocked = (report) => { if (!linesOpen(report)) throw new Error('locked'); return report; };
export function addLine(report, line) {
  const r = unlocked(report);
  return { ...r, lines: [...r.lines, { ...line, id: line.id || newId(), daywork_id: r.id, sort: r.lines.length }], edited_at: new Date().toISOString() };
}
export function removeLine(report, lineId) {
  const r = unlocked(report);
  return { ...r, lines: r.lines.filter(l => l.id !== lineId), edited_at: new Date().toISOString() };
}

// labels shared by the quantities view and the invoice
// a quantity with its unit, the same text on the report, the print, the approve page and the invoice line: 3.0 h, 2.25 h, 1 load
export function fmtQty(q, unit) {
  const n = Math.round(num(q) * 100) / 100;
  if (unit === 'lump') return 'lump';
  const s = unit === 'h' && Number.isInteger(n) ? n.toFixed(1) : String(n);
  return unit ? `${s} ${unit === 'loads' && n === 1 ? 'load' : unit}` : s;
}
const subLabel = (l) => [l.trade && l.name ? `${l.trade} (${l.name})` : (l.trade || l.name || ''), l.description || ''].filter(Boolean).join(' ');
function lineLabel(l) {
  if (l.kind === 'crew') return [l.name, l.trade].filter(Boolean).join(', ');
  if (l.kind === 'sub') return subLabel(l);
  if (l.kind === 'material') return [l.code, l.description].filter(Boolean).join(' ');
  return l.description || '';
}
// what builders, staff and the client see: quantities only, never a money field
export function quantitiesView(report, job) {
  return {
    number: report.number, job: `${job.number} ${job.name}`, date: report.work_date,
    recordedBy: report.recorder_name || '', askedBy: report.asked_by || '', description: report.description || '', state: report.state,
    lines: report.lines.map(l => ({ kind: l.kind, label: lineLabel(l), qty: num(l.qty), unit: l.unit || '' })),
    signed: report.signed_name ? { name: report.signed_name, at: report.signed_at, method: report.sign_method } : null,
  };
}

// a setting, cost or retail as a number, or NaN when missing or blank (so the line stays unpriced, never $0.00)
const val = (x) => (x == null || String(x).trim() === '' ? NaN : Number(x));
function chargeRate(line, s, priceList) {
  const cost = val(line.cost);
  if (line.kind === 'crew') return val(line.trade === 'labourer' ? s.labourer_rate : s.builder_rate); // Iro and staff at the builder rate
  if (line.kind === 'sub') return cost * (1 + val(s.sub_markup));
  if (line.kind === 'plant') return cost * (1 + val(s.plant_markup));
  if (line.code) return val(priceList[line.code]);                          // material at retail
  return cost * val(s.sourced_factor);                                     // free material line, the SOURCED rule
}
export function priceLine(line, settings, priceList) {
  const rate = chargeRate(line, settings, priceList);
  if (!Number.isFinite(rate)) return null;
  const charge_rate = r2(rate);
  return { charge_rate, line_total: r2(num(line.qty) * charge_rate) };
}
const isPriced = (p) => !!p && Number.isFinite(val(p.charge_rate)) && Number.isFinite(val(p.line_total));
// what a price was saved for: the fields of the line that decide its charge. Saved with the price (tt_daywork_prices.basis).
const txt = (x) => (x == null ? '' : String(x));
export function priceBasis(line) {
  return JSON.stringify({ kind: txt(line.kind), name: txt(line.name), trade: txt(line.trade), code: txt(line.code),
    description: txt(line.description), unit: txt(line.unit), qty: num(line.qty) });
}
// a saved price counts only while it still fits the line: it was saved for this very line (priceBasis) and its total is
// the line's quantity x its rate, to the cent. A price saved before the line was edited (another quantity, or a builder
// made a labourer at the same hours) is stale: totals count the line as unpriced and the export refuses it.
// The settings are not part of it: a rate changed later never touches a price already saved (spec 5.2).
export function priceIsCurrent(line, price) {
  return isPriced(price) && price.basis === priceBasis(line)
    && Math.abs(r2(num(line.qty) * val(price.charge_rate)) - val(price.line_total)) < 0.005;
}
export function totals(lines, prices, settings) {
  const vatRate = val(settings.vat);
  if (!Number.isFinite(vatRate)) throw new Error('vat');
  let sum = 0, unpriced = 0;
  for (const l of lines) { const p = prices[l.id]; if (priceIsCurrent(l, p)) sum += val(p.line_total); else unpriced++; }
  const excl = r2(sum), vat = r2(excl * vatRate);
  return { excl, vat, incl: r2(excl + vat), unpriced };
}

// Qontro quote import: M01 heading per report, crew and free lines as MISC1, subs and plant as one lump at their total
const cell = (v) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const money = (x) => { const n = val(x); if (!Number.isFinite(n)) throw new Error('unpriced'); return n.toFixed(2); };
const qtyUnit = (l) => (l.unit && l.unit !== 'lump' ? ` ${fmtQty(l.qty, l.unit)}` : '');   // 2.25 h stays 2.25 h
function csvRow(l, p) {
  if (l.kind === 'crew') return ['MISC1', num(l.qty), money(p.charge_rate), `${l.trade === 'labourer' ? 'labourer' : 'builder'} per hour (${l.name})`];
  if (l.kind === 'material') return [l.code || 'MISC1', num(l.qty), money(p.charge_rate), l.description];
  return ['MISC1', 1, money(p.line_total), lineLabel(l) + qtyUnit(l)];
}
export function invoiceCsv(reports, linesByReport, pricesByLine) {
  const rows = [['Code', 'qty', 'price', 'desc1', 'desc2']];
  for (const r of reports) {
    rows.push(['M01', 1, '0.00', `DAYWORK ${r.number}: ${r.description || ''}`.toUpperCase(), '']);
    for (const l of linesByReport[r.id] || []) {
      const p = pricesByLine[l.id];
      if (!priceIsCurrent(l, p)) throw new Error('unpriced');
      const row = csvRow(l, p);
      rows.push([row[0], row[1], row[2], String(row[3] || '').toUpperCase(), '']);
    }
  }
  return rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
