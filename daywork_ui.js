// CIBS Time daywork screens: the report list, one report (header, lines by kind, photos), the signature pad, print (report
// and blank sheet), send for approval, signed on paper; supervisor only: the Prices tab, void, copy, export, mark invoiced,
// the A4 export summary and the extras line on a job. Spec: docs/superpowers/specs/2026-11-16-daywork-report-design.md sections 5.1 to 5.6.
// Builders and staff never get money: every price, setting and price list read, and every money word, sits behind sup()
// and is neither requested nor rendered in a worker session. No rate or price is written in this file: they come from
// tt_settings and tt_price_list at run time. Reports and lines go through the daywork store (phone first, then sync);
// prices, void or invoiced on a signed report, the approval link and the export need signal.
// A screen never waits for the network: it is drawn from the phone at once, and the photos on the server, the signature
// image, the money on the list and the Prices tab are filled in when they arrive (or not at all on a weak signal).
// Sign, Send for approval and Mark signed by paper always leave the Prices tab first: the phone may be in the client's hand.
import * as D from './daywork.js';

const KIND_TITLE = { crew: 'Crew', sub: 'Subcontractors', material: 'Materials', plant: 'Plant and cartage' };
const KIND_SHORT = { crew: 'Crew', sub: 'Subbie', material: 'Material', plant: 'Plant' };
// sign first: the client's signature is a go-ahead; the lines stay open until Work finished (done)
const STATE_TEXT = { draft: 'Draft', sent: 'Sent to client', signed: 'Go-ahead signed', done: 'Work finished', invoiced: 'Invoiced', void: 'Void' };
const STATE_TAG = { draft: '', sent: '', signed: 'ok', done: 'lock', invoiced: 'lock', void: 'red' };
const METHOD = { phone: 'on the phone', link: 'by link', paper: 'on paper' };
const SUBS = [
  { k: 'mp', label: 'Mamanu plumber', name: 'Mamanu', trade: 'Plumber' },
  { k: 'me', label: 'Mamanu electrician', name: 'Mamanu', trade: 'Electrician' },
  { k: 'hiab', label: 'HIAB', name: 'HIAB', trade: '' },
  { k: 'other', label: 'Other' },
];
const TRADES = ['builder', 'labourer', 'staff'];
const HOW = ['on site', 'by phone', 'by message'];
const APPROVE_URL = 'https://realfew.github.io/cibs-time/approve.html?t=';
const NOJOB = { number: '', name: '' };

const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
export const fmtQty = D.fmtQty;
const fmtMoney = (x) => '$' + Number(x).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lineLabel = (l) => D.quantitiesView({ lines: [l] }, NOJOB).lines[0].label;
// saved prices that no longer fit their line (the line was edited after pricing): D.totals counts them as unpriced
const staleCount = (lines, prices) => lines.filter(l => prices[l.id] && !D.priceIsCurrent(l, prices[l.id])).length;
const unpricedText = (n, stale) => `${n} not priced${stale ? ` (${stale} changed, save again)` : ''}`;
const num = (s) => { const t = String(s ?? '').trim().replace(',', '.'); return t === '' ? NaN : Number(t); };

export function dayworkUi(ctx) {
  const { sb, app, $, $$, esc, modal, closeModal, toast, download, shrinkImage, pickJob, dayName, dayLabel, todayYmd, nowIso, loadWorkers, syncNow, R, DEMO } = ctx;
  const sup = () => app.me?.role === 'supervisor';
  const st = { open: null, tab: 'q', ack: new Set(), costs: {}, tok: 0, price: null, money: undefined };   // money: undefined = not loaded yet
  const sec = () => $('#s-daywork');
  const when = (iso) => (iso ? `${dayLabel(R.localDate(iso))} ${R.localTime(iso)}` : '');
  const dateText = (ymd) => (ymd ? `${dayName(ymd)} ${dayLabel(ymd)}` : '');
  const jobOf = (r) => (app.jobs || []).find(j => j.id === r.job_id) || (app.allJobs || []).find(j => j.id === r.job_id) || { number: String(r.number || '').split('-')[0], name: '' };
  const qv = (r) => { const v = D.quantitiesView({ ...r, lines: r.lines || [] }, jobOf(r)); return { ...v, job: v.job.trim() }; };
  const stateTag = (r) => `<span class="tag ${STATE_TAG[r.state] || ''}">${STATE_TEXT[r.state] || esc(r.state)}</span>`;
  const linesCount = (r) => { const n = (r.lines || []).length; return n ? `${n} line${n > 1 ? 's' : ''}` : 'No lines yet'; };

  // ---------------------------------------------------------------- screen
  // background renders (sync, store changes) never wipe a field being typed in; our own actions paint at once
  function render() {
    const s = sec(), a = document.activeElement;
    if (s && a && s.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
    return paint();
  }
  async function paint() {
    const s = sec(); if (!s || !app.dw || !app.me) return;
    const tok = ++st.tok;
    try { if (st.open) await reportScreen(tok); else await listScreen(tok); }
    catch (e) { console.error('daywork', e); if (tok === st.tok) s.innerHTML = `<div class="empty">Something went wrong: ${esc(e.message)}</div>`; }
  }
  const home = () => { st.open = null; st.tab = 'q'; };
  const open = (id) => { st.open = id; st.tab = 'q'; st.costs = {}; paint(); window.scrollTo(0, 0); };
  async function save(r) {
    try { const out = await app.dw.put(r); syncNow(); return out; }
    catch (e) { toast(e.message === 'locked' ? 'This report is locked.' : e.message === 'state' ? 'Only Iro can do that.' : e.message === 'no lines' ? 'Add at least one line first.' : 'Not saved: ' + e.message); return null; }
  }

  // ---------------------------------------------------------------- list
  async function listScreen(tok) {
    refreshNames();
    const reports = await app.dw.list(), failed = await app.dw.failed();
    const parkedReports = failed.filter(f => f.report), parkedPhotos = failed.filter(f => f.photo);
    if (tok !== st.tok) return;
    const numberOf = (id) => reports.find(r => r.id === id)?.number || parkedReports.find(f => f.id === id)?.report?.number || 'a report';
    const card = (r) => `<button class="card dwrow" data-id="${esc(r.id)}">
        <div class="row"><span class="mono small">${esc(r.number)}</span><span class="sp"></span>${stateTag(r)}</div>
        <div class="j">${esc(r.description || 'No description yet')}</div>
        <div class="small muted">${esc(qv(r).job)}, ${dateText(r.work_date)}${sup() ? ', by ' + esc(r.recorder_name || '') : ''}</div>
        <div class="row small" style="margin-top:.2rem"><span class="muted">${linesCount(r)}</span><span class="sp"></span>${sup() ? `<span data-money="${esc(r.id)}">${moneyCell(r, st.money)}</span>` : ''}</div>
      </button>`;
    sec().innerHTML = `<h1>Day<em>work</em></h1>
      <p class="small muted">Extras the client asks for on site: write down what is asked, get the go-ahead signed, then record the crew, subbies, materials and plant as the work goes.</p>
      <div class="row" style="margin:.6rem 0;flex-wrap:wrap"><button class="btn" data-act="new">New report</button><button class="btn ghost sm" data-act="blank">Print blank sheet</button>${sup() ? '<button class="btn ghost sm" data-act="export">Export</button>' : ''}</div>
      ${parkedReports.length ? `<div class="card dwwarn"><span class="lbl">Refused by the server</span>${parkedReports.map(f => `<button class="item dwrow" data-id="${esc(f.id)}" style="padding:.5rem 0"><b class="mono small">${esc(f.report?.number || '')}</b> ${esc(f.message)}${f.report?.signed_name ? `<br><span class="small">Signed here by ${esc(f.report.signed_name)}, ${when(f.report.signed_at)} (${METHOD[f.report.sign_method] || ''})</span>` : ''}</button>`).join('')}</div>` : ''}
      ${parkedPhotos.length ? `<div class="card dwwarn"><span class="lbl">Photos refused by the server</span>${parkedPhotos.map(f => `<div class="small" style="padding:.3rem 0">${esc(numberOf(f.daywork_id))}: ${esc(f.message)}</div>`).join('')}</div>` : ''}
      ${reports.length ? reports.map(card).join('') : '<div class="empty">No daywork reports yet</div>'}`;
    sec().onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.id) return open(b.dataset.id);
      if (b.dataset.act === 'new') return newReport();
      if (b.dataset.act === 'blank') return printHtml(blankHtml());
      if (b.dataset.act === 'export' && sup()) return exportFlow();
    };
    // supervisor only: the list is drawn from the phone (with the money of the last load, if any) and the totals follow
    if (sup()) {
      const meId = app.me.id;
      loadMoney().then(money => {
        if (!sup() || app.me.id !== meId) return;                  // signed out meanwhile
        st.money = money;
        if (tok !== st.tok || st.open) return;
        for (const el of $$('[data-money]', sec())) { const r = reports.find(x => x.id === el.dataset.money); if (r) el.innerHTML = moneyCell(r, money); }
      }).catch(e => console.warn('daywork money', e));
    }
  }
  // supervisor only: the settings and every saved line price, or null without signal
  async function loadMoney() {
    if (!sup()) return null;
    const [s, p] = await Promise.all([sb.from('tt_settings').select('key,value'), sb.from('tt_daywork_prices').select('line_id,cost,charge_rate,line_total,basis')]);
    if (s.error || p.error || !s.data || !p.data) return null;
    return { settings: Object.fromEntries(s.data.map(x => [x.key, x.value])), prices: Object.fromEntries(p.data.map(x => [x.line_id, x])) };
  }
  function moneyCell(r, money) {
    if (!sup() || r.state === 'void' || !(r.lines || []).length || money === undefined) return '';
    if (!money) return '<span class="muted">needs signal</span>';
    try {
      const t = D.totals(r.lines, money.prices, money.settings), stale = staleCount(r.lines, money.prices);
      if (t.unpriced === r.lines.length && !stale) return '<span class="tag">not priced yet</span>';
      return `<b class="mono">${fmtMoney(t.incl)} incl</b>${t.unpriced ? ` <span class="tag">${unpricedText(t.unpriced, stale)}</span>` : ''}`;
    } catch { return '<span class="tag red">VAT missing in settings</span>'; }
  }

  // ---------------------------------------------------------------- header (new report, edit)
  // The tag in a report number is different for every worker (D.workerTag over the names of tt_worker_names, the view
  // behind the sign-in tiles: names only, readable by everyone). A form never waits for the server: it uses the names
  // kept on the phone (tt_names, as the sign-in screen keeps them), refreshed in the background from the list screen.
  let crewNames = null, namesAt = 0;
  function refreshNames() {
    if (Date.now() - namesAt < 600000) return;
    namesAt = Date.now();
    Promise.resolve().then(() => sb.from('tt_worker_names').select('name,slug').order('name')).then(({ data }) => {
      if (!data) { namesAt = 0; return; }
      crewNames = data.map(n => n.name);
      try { localStorage.setItem('tt_names', JSON.stringify(data)); } catch {}
    }).catch(() => { namesAt = 0; });
  }
  function workerTag(name) {
    if (!crewNames) { try { crewNames = (JSON.parse(localStorage.getItem('tt_names') || 'null') || []).map(n => n.name); } catch { crewNames = []; } }
    return D.workerTag(name, crewNames);
  }
  function splitAsked(s) {
    const t = String(s || ''), i = t.lastIndexOf(', ');
    if (i >= 0 && HOW.includes(t.slice(i + 2))) return { who: t.slice(0, i), how: t.slice(i + 2) };
    return { who: t, how: HOW[0] };
  }
  function newReport() { pickJob(job => headerForm(null, { job, date: todayYmd(), who: '', how: HOW[0], what: '' })); }
  function headerForm(r, d) {
    const m = modal(`<h2>${r ? 'Edit report' : 'New daywork report'}</h2>
      <span class="lbl">Job</span><button class="btn ghost" data-act="job" style="width:100%;justify-content:flex-start;margin:.3rem 0">${d.job ? esc(`${d.job.number} ${d.job.name}`) : 'Pick a job'}</button>
      <label class="field"><span class="lbl">Date of the work</span><input type="date" name="date" value="${esc(d.date)}" max="${todayYmd()}"></label>
      <label class="field"><span class="lbl">Asked by</span><input name="who" value="${esc(d.who)}" placeholder="Name of the client"></label>
      <div class="chips" data-how>${HOW.map(h => `<button data-h="${h}" aria-pressed="${h === d.how}">${cap(h)}</button>`).join('')}</div>
      <label class="field"><span class="lbl">What was asked for</span><textarea name="what" rows="2" placeholder="Shelf in the nook and 2 extra power points">${esc(d.what)}</textarea></label>
      <div class="msg"></div>
      <div class="row"><button class="btn" data-act="save">${r ? 'Save' : 'Create report'}</button><button class="btn ghost" data-act="close">Cancel</button></div>`);
    const cur = () => ({ ...d, date: $('[name=date]', m).value, who: $('[name=who]', m).value, what: $('[name=what]', m).value });
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.h) { d.how = b.dataset.h; $$('[data-h]', m).forEach(x => x.setAttribute('aria-pressed', x === b)); return; }
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act === 'job') { const keep = cur(); return pickJob(job => headerForm(r, { ...keep, job })); }
      if (b.dataset.act !== 'save') return;
      const v = cur(), msg = $('.msg', m);
      if (!v.job) return msg.textContent = 'Pick the job';
      if (!v.date) return msg.textContent = 'Pick the date';
      if (!v.who.trim()) return msg.textContent = 'Who asked for it?';
      if (!v.what.trim()) return msg.textContent = 'What was asked for?';
      const askedBy = `${v.who.trim()}, ${v.how}`;
      const existing = (await app.dw.list()).filter(x => !r || x.id !== r.id).map(x => x.number);
      if (!r) {
        const rep = D.newReport({ jobId: v.job.id, jobNumber: v.job.number, recordedBy: app.me.id, recorderName: app.me.name, tag: workerTag(app.me.name), date: v.date, askedBy, description: v.what.trim(), existing });
        if (!(await save(rep))) return;
        closeModal(); return open(rep.id);
      }
      const latest = await app.dw.get(r.id);
      if (!D.headerOpen(latest)) { closeModal(); return toast('The client has signed: what was asked for can no longer change.'); }
      // a draft takes a new number when its job or date changes (never once signed)
      const renumber = latest.job_id !== v.job.id || latest.work_date !== v.date, recorder = latest.recorder_name || app.me.name;
      const number = renumber ? D.reportNumber(v.job.number, v.date, recorder, existing, workerTag(recorder)) : latest.number;
      if (await save({ ...latest, job_id: v.job.id, work_date: v.date, asked_by: askedBy, description: v.what.trim(), number })) { closeModal(); paint(); }
    };
  }

  // ---------------------------------------------------------------- one report
  async function reportScreen(tok) {
    const r = await app.dw.get(st.open);
    if (!r || r.deleted) { st.open = null; return listScreen(tok); }
    const failed = await app.dw.failed();
    const parked = failed.find(f => f.id === r.id && f.report), parkedPhotos = failed.filter(f => f.photo && f.daywork_id === r.id);
    const holding = !!parked && !st.ack.has(r.id);           // show the parked copy before the server copy can be edited
    // the go-ahead freezes the header; the lines and photos stay open until Work finished
    const locked = D.isLocked(r), editable = D.linesOpen(r) && !holding, headerEditable = D.headerOpen(r) && !holding;
    const own = await app.dw.photos(r.id);                         // on this phone: no network before the screen is drawn
    const photos = localPhotos(r, own), sigBlob = r.signature_path ? own.find(p => p.path === r.signature_path)?.blob : null;
    const sigUrl = sigBlob ? URL.createObjectURL(sigBlob) : null;
    const tab = sup() ? st.tab : 'q';
    if (tok !== st.tok) return;
    // the Prices tab of this report already on screen stays as it is until the new one arrives (no jump of the page)
    const oldPrices = tab === 'p' ? $('[data-prices]', sec()) : null;
    const pricesNow = oldPrices && oldPrices.dataset.prices === r.id ? oldPrices.innerHTML : '<div class="card"><div class="empty">Loading the prices</div></div>';
    const v = qv(r), canSign = !holding && D.canSign(r), running = r.state === 'signed' && !holding, canFinish = running && D.canFinish(r);
    sec().innerHTML = `
      <button class="btn ghost sm" data-act="back">&lsaquo; Daywork</button>
      <div class="row" style="margin-top:.8rem"><span class="lbl">Daywork ${esc(r.number)}</span><span class="sp"></span>${stateTag(r)}</div>
      <h1 style="margin-top:.3rem">${esc(r.description || 'No description yet')}</h1>
      ${holding ? parkedHtml(parked) : ''}
      ${parkedPhotos.length ? `<div class="card dwwarn"><span class="lbl">Photos refused by the server</span>${parkedPhotos.map(f => `<div class="small">${esc(f.message)}</div>`).join('')}</div>` : ''}
      <div class="card">
        <table><tr><td class="muted">Job</td><td>${esc(v.job)}</td></tr><tr><td class="muted">Date</td><td>${dateText(r.work_date)}</td></tr>
        <tr><td class="muted">Recorded by</td><td>${esc(v.recordedBy)}</td></tr><tr><td class="muted">Asked by</td><td>${esc(v.askedBy)}</td></tr></table>
        ${headerEditable ? '<div class="row" style="margin-top:.5rem"><span class="sp"></span><button class="btn ghost sm" data-act="edit">Edit</button></div>' : ''}
      </div>
      ${sup() ? `<div class="chips"><button data-tab="q" aria-pressed="${tab === 'q'}">Quantities</button><button data-tab="p" aria-pressed="${tab === 'p'}">Prices</button></div>` : ''}
      ${tab === 'p' ? `<div data-prices="${esc(r.id)}">${pricesNow}</div>` : `<div class="card" style="padding:.3rem 1rem">${linesHtml(r, editable)}</div>
        <h2>Photos</h2>
        <div class="thumbs">${photos.map(thumbHtml).join('') || '<span class="small muted" data-nophotos>No photos</span>'}</div>
        ${editable ? '<button class="btn ghost sm" data-act="photo" style="margin-top:.5rem">Add photo</button>' : ''}`}
      ${r.signed_name ? `<div class="card"${r.state === 'signed' ? ' style="border-color:var(--ok)"' : ''}><span class="lbl">Go-ahead signed</span><span data-sig>${sigUrl ? sigHtml(sigUrl) : ''}</span>
        <div><b>${esc(r.signed_name)}</b> <span class="mono small">${when(r.signed_at)}</span> <span class="small muted">(${METHOD[r.sign_method] || ''})</span></div></div>` : ''}
      ${running ? '<p class="small muted">The client gave the go-ahead. Record the hours, materials and plant as the work goes, then tap Work finished.</p>' : ''}
      ${r.state === 'done' ? '<p class="small muted">Work finished: the lines are locked. ' + (sup() ? 'Reopen it to change a line, until it is invoiced.' : 'Ask Iro to reopen it if a line is wrong.') + '</p>' : ''}
      ${r.state === 'invoiced' ? '<p class="small muted">Invoiced: this report is locked.</p>' : ''}
      ${canSign ? `<div class="dwactions"><button class="btn" data-act="sign">Sign</button><button class="btn dark" data-act="send">Send for approval</button>
        <button class="btn ghost" data-act="paper">Mark signed by paper</button><button class="btn ghost" data-act="print">Print</button></div>`
        : `<div class="dwactions">${canFinish ? '<button class="btn" data-act="finish">Work finished</button>' : running ? '<p class="small muted" style="grid-column:1/-1">Work finished needs at least one line.</p>' : ''}<button class="btn ghost" data-act="print">Print</button></div>`}
      ${sup() ? `<div class="row" style="margin:.4rem 0 1rem">${r.state !== 'void' ? '<button class="btn ghost sm" data-act="void" style="color:var(--red)">Void</button>' : ''}<button class="btn ghost sm" data-act="copy">Copy</button>${r.state === 'done' ? '<button class="btn ghost sm" data-act="reopen">Reopen</button>' : ''}</div>` : ''}`;
    const s = sec();
    s.onclick = async (e) => {
      const b = e.target.closest('button'), ln = e.target.closest('[data-line]');
      if (b?.dataset.tab) { st.tab = b.dataset.tab; return paint(); }
      if (b?.dataset.del) return removeLine(r.id, b.dataset.del);
      if (b?.dataset.add) return lineForm(b.dataset.add, r, null);
      if (b?.dataset.price) return savePrices(r.id, [b.dataset.price]);
      if (ln && !b && editable && st.tab !== 'p') { const l = r.lines.find(x => x.id === ln.dataset.line); if (l) return lineForm(l.kind, r, l); }
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'back') { home(); return paint(); }
      if (act === 'edit') { const a = splitAsked(r.asked_by); return headerForm(r, { job: jobOf(r).id ? jobOf(r) : null, date: r.work_date, who: a.who, how: a.how, what: r.description }); }
      if (act === 'photo') return addPhoto(r);
      if (act === 'sign') return signPad(r);
      if (act === 'send') return sendForm(r);
      if (act === 'paper') return paperForm(r);
      if (act === 'finish') return finishWork(r);
      if (act === 'print') return printReport(r, false);
      if (act === 'keep') return keepParked(parked);
      if (act === 'server') { st.ack.add(r.id); return paint(); }
      if (sup()) {
        if (act === 'void') return voidForm(r);
        if (act === 'reopen') return reopenReport(r);
        if (act === 'copy') return copyReport(r);
        if (act === 'saveall') return savePrices(r.id, null);
        if (act === 'printp') return printReport(r, true);
      }
    };
    // what needs the network follows the drawn screen, and only while this screen is still the one shown
    const shown = () => tok === st.tok;
    if (sup() && tab === 'p') {
      pricesHtml(r).then(html => { const box = $('[data-prices]', s); if (!shown() || !box) return; box.innerHTML = html; wirePrices(r); })
        .catch(e => { console.warn('daywork prices', e); const box = $('[data-prices]', s); if (shown() && box) box.innerHTML = '<div class="card">Prices need signal.</div>'; });
    } else {
      remotePhotos(r, photos).then(more => {
        const box = $('.thumbs', s); if (!shown() || !box || !more.length) return;
        $('[data-nophotos]', box)?.remove(); box.insertAdjacentHTML('beforeend', more.map(thumbHtml).join(''));
      }).catch(e => console.warn('daywork photos', e));
    }
    if (r.signed_name && r.signature_path && !sigUrl) {
      signatureUrl(r).then(url => { const box = $('[data-sig]', s); if (shown() && box && url) box.innerHTML = sigHtml(url); }).catch(e => console.warn('daywork signature', e));
    }
  }
  const thumbHtml = (p) => `<span class="${p.local ? 'cloud' : ''}"><img src="${esc(p.url)}" alt="${p.paper ? 'signed paper copy' : 'photo'}"></span>`;
  const sigHtml = (url) => `<img class="dwsig" src="${esc(url)}" alt="Signature">`;
  function linesHtml(r, editable) {
    return D.KINDS.map(k => {
      const ls = r.lines.filter(l => l.kind === k);
      return `<div class="dwkind"><div class="row"><span class="lbl">${KIND_TITLE[k]}</span><span class="sp"></span>${editable ? `<button class="btn ghost sm" data-add="${k}">Add</button>` : ''}</div>
        ${ls.length ? ls.map(l => `<div class="dwline" data-line="${esc(l.id)}"${editable ? ' role="button"' : ''}><span>${esc(lineLabel(l))}${sup() && D.addedAfterGoAhead(r, l) ? ' <span class="tag">after go-ahead</span>' : ''}</span><span class="sp"></span><b class="mono">${esc(fmtQty(l.qty, l.unit))}</b>${editable ? `<button class="x" data-del="${esc(l.id)}" aria-label="Remove line">&times;</button>` : ''}</div>`).join('') : '<div class="small muted">None</div>'}</div>`;
    }).join('');
  }
  function parkedHtml(f) {
    const p = f.report || {};
    return `<div class="card dwwarn"><span class="lbl">Refused by the server</span>
      <p class="small">${esc(f.message)}</p>
      ${p.signed_name ? `<p class="small">Signed here by <b>${esc(p.signed_name)}</b>, ${when(p.signed_at)} (${METHOD[p.sign_method] || ''}). That copy had:</p>
        <table class="small">${(p.lines || []).map(l => `<tr><td>${esc(lineLabel(l))}</td><td class="n">${esc(fmtQty(l.qty, l.unit))}</td></tr>`).join('')}</table>` : ''}
      <p class="small muted">Below is the copy the server holds.</p>
      <div class="row" style="margin-top:.5rem;flex-wrap:wrap">${p.signed_name ? '<button class="btn sm" data-act="keep">Send the signed copy again</button>' : ''}<button class="btn ghost sm" data-act="server">Use the server copy</button></div></div>`;
  }
  async function keepParked(f) {
    if (!f?.report) return;
    if (await save(f.report)) { toast('Signed copy queued again'); paint(); }
  }
  async function removeLine(reportId, lineId) {
    const cur = await app.dw.get(reportId);
    if (!D.linesOpen(cur)) return toast('Work finished: this report is locked.');
    if (await save(D.removeLine(cur, lineId))) paint();
  }
  async function saveLine(reportId, line) {
    const cur = await app.dw.get(reportId);
    if (!D.linesOpen(cur)) { closeModal(); return toast('Work finished: this report is locked.'); }
    const next = line.id && cur.lines.some(l => l.id === line.id)
      ? { ...cur, lines: cur.lines.map(l => (l.id === line.id ? { ...l, ...line } : l)), edited_at: nowIso() }
      : D.addLine(cur, line);
    if (await save(next)) { closeModal(); paint(); }
  }

  // ---------------------------------------------------------------- line forms
  function lineForm(kind, r, line) {
    if (kind === 'crew') return crewForm(r, line);
    if (kind === 'sub') return subForm(r, line);
    if (kind === 'material') return materialForm(r, line);
    return plantForm(r, line);
  }
  const chipRow = (attr, items, on) => `<div class="chips" ${attr}>${items.map(([k, label]) => `<button data-k="${esc(k)}" aria-pressed="${k === on}">${esc(label)}</button>`).join('')}</div>`;
  const press = (box, k) => $$('button', box).forEach(x => x.setAttribute('aria-pressed', x.dataset.k === k));
  const buttons = (line) => `<div class="msg"></div><div class="row"><button class="btn" data-act="save">${line ? 'Save' : 'Add line'}</button><button class="btn ghost" data-act="close">Cancel</button></div>`;

  async function crewForm(r, line) {
    const day = r.work_date;
    const entries = (await app.store.list(day, day)).filter(e => e.job_id === r.job_id && !e.deleted);
    const logged = new Set(entries.map(e => e.worker_id));
    let people;   // { id, name, trade }; a worker knows only their own id and trade
    if (sup()) people = (await loadWorkers()).filter(w => w.active || logged.has(w.id)).map(w => ({ id: w.id, name: w.name, trade: w.trade }));
    else {
      const { data } = await sb.from('tt_worker_names').select('name,slug').order('name');
      let names = data; if (!names) { try { names = JSON.parse(localStorage.getItem('tt_names') || '[]'); } catch { names = []; } }
      people = names.map(n => (n.name === app.me.name ? { id: app.me.id, name: n.name, trade: app.me.trade } : { id: null, name: n.name, trade: null }));
      if (!people.some(p => p.id === app.me.id)) people.unshift({ id: app.me.id, name: app.me.name, trade: app.me.trade });
    }
    const here = people.filter(p => p.id && logged.has(p.id)), rest = people.filter(p => !(p.id && logged.has(p.id)));
    let pick = line ? { id: line.worker_id || null, name: line.name, trade: line.trade } : null, trade = line?.trade || null;
    const chip = (p, i) => `<button data-p="${i}" aria-pressed="${!!pick && pick.name === p.name}">${esc(p.name)}</button>`;
    const all = [...here, ...rest];
    const m = modal(`<h2>Crew hours</h2><span class="lbl">${esc(qv(r).job)}, ${dateText(day)}</span>
      <span class="lbl" style="margin-top:.6rem">Logged time on this job that day</span>
      <div class="chips" data-people>${here.length ? here.map((p, i) => chip(p, i)).join('') : '<span class="small muted">Nobody yet</span>'}</div>
      <span class="lbl">Everyone</span>
      <div class="chips" data-people>${rest.map((p, i) => chip(p, here.length + i)).join('')}</div>
      <span class="lbl">Trade</span>${chipRow('data-trades', TRADES.map(t => [t, cap(t)]), trade)}
      <label class="field"><span class="lbl">Hours on this extra</span><input type="number" name="qty" step="0.25" min="0" inputmode="decimal" value="${line ? esc(line.qty) : ''}"></label>
      <p class="small muted">Only the hours spent on this extra. Time entries stay as they are.</p>
      ${buttons(line)}`);
    m.onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.p != null) {
        pick = all[+b.dataset.p]; $$('[data-p]', m).forEach(x => x.setAttribute('aria-pressed', x === b));
        trade = pick.trade || null; press($('[data-trades]', m), trade);   // unknown trade (a worker recording someone else): pick it
        return;
      }
      if (b.closest('[data-trades]')) { trade = b.dataset.k; return press($('[data-trades]', m), trade); }
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'save') return;
      const qty = num($('[name=qty]', m).value), msg = $('.msg', m);
      if (!pick) return msg.textContent = 'Pick who worked';
      if (!trade) return msg.textContent = 'Pick the trade';
      if (!(qty > 0)) return msg.textContent = 'Enter the hours';
      saveLine(r.id, { ...(line ? { id: line.id } : {}), kind: 'crew', worker_id: pick.id || null, name: pick.name, trade, code: null, description: '', qty, unit: 'h' });
    };
  }

  function subForm(r, line) {
    let who = 'mp', mode = 'hours';
    let firm = '', trade = '', people = 1, hours = '', what = '';
    if (line) {
      const s = SUBS.find(x => x.name && x.name === line.name && x.trade === (line.trade || ''));
      who = s ? s.k : 'other'; firm = line.name || ''; trade = line.trade || '';
      if (line.unit === 'lump') { mode = 'lump'; what = line.description || ''; }
      else { people = +(/^(\d+) people/.exec(line.description || '')?.[1] || 1); hours = r2((Number(line.qty) || 0) / people); }
    }
    const m = modal(`<h2>Subcontractor</h2>
      ${chipRow('data-who', SUBS.map(s => [s.k, s.label]), who)}
      <div data-other class="${who === 'other' ? '' : 'hidden'}">
        <label class="field"><span class="lbl">Firm</span><input name="firm" value="${esc(firm)}"></label>
        <label class="field"><span class="lbl">Trade</span><input name="trade" value="${esc(trade)}" placeholder="Painter"></label></div>
      ${chipRow('data-mode', [['hours', 'People x hours'], ['lump', 'Lump']], mode)}
      <div data-hours class="${mode === 'hours' ? 'row' : 'hidden'}"><label class="field" style="flex:1"><span class="lbl">People</span><input type="number" name="people" min="1" step="1" value="${people}"></label>
        <label class="field" style="flex:1"><span class="lbl">Hours each</span><input type="number" name="hours" min="0" step="0.25" inputmode="decimal" value="${esc(hours)}"></label></div>
      <label data-lump class="field ${mode === 'lump' ? '' : 'hidden'}"><span class="lbl">What they did</span><input name="what" value="${esc(what)}" placeholder="Wired 2 power points"></label>
      ${buttons(line)}`);
    m.onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.closest('[data-who]')) { who = b.dataset.k; press($('[data-who]', m), who); $('[data-other]', m).classList.toggle('hidden', who !== 'other'); return; }
      if (b.closest('[data-mode]')) { mode = b.dataset.k; press($('[data-mode]', m), mode); $('[data-hours]', m).className = mode === 'hours' ? 'row' : 'hidden'; $('[data-lump]', m).classList.toggle('hidden', mode !== 'lump'); return; }
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'save') return;
      const msg = $('.msg', m), s = SUBS.find(x => x.k === who);
      const name = who === 'other' ? $('[name=firm]', m).value.trim() : s.name, tr = who === 'other' ? $('[name=trade]', m).value.trim() : s.trade;
      if (!name && !tr) return msg.textContent = 'Enter the firm or the trade';
      const base = { ...(line ? { id: line.id } : {}), kind: 'sub', worker_id: null, name: name || null, trade: tr || null, code: null };
      if (mode === 'lump') {
        const w = $('[name=what]', m).value.trim(); if (!w) return msg.textContent = 'What did they do?';
        return saveLine(r.id, { ...base, description: w, qty: 1, unit: 'lump' });
      }
      const p = Math.round(num($('[name=people]', m).value)), h = num($('[name=hours]', m).value);
      if (!(p >= 1)) return msg.textContent = 'How many people?';
      if (!(h > 0)) return msg.textContent = 'Enter the hours';
      saveLine(r.id, { ...base, description: p > 1 ? `${p} people x ${h} h` : '', qty: r2(p * h), unit: 'h' });
    };
  }

  // item list: code, description, unit (tt_items, never the retail), kept on the phone for searching offline
  async function loadItems() {
    let cached = null; try { cached = JSON.parse(localStorage.getItem('tt_items') || 'null'); } catch {}
    if (cached && cached.at > Date.now() - 12 * 3600000 && cached.rows?.length) return cached.rows;
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from('tt_items').select('code,description,unit').order('code').range(from, from + 999);
      if (error || !data) return cached?.rows || rows;
      rows.push(...data); if (data.length < 1000) break;
    }
    try { localStorage.setItem('tt_items', JSON.stringify({ at: Date.now(), rows })); } catch {}
    return rows;
  }
  function searchItems(items, q) {
    const s = q.trim().toLowerCase(); if (!s) return [];
    const words = s.split(/\s+/);
    const score = (it) => {
      const code = String(it.code).toLowerCase(), d = String(it.description || '').toLowerCase();
      if (code === s) return 0;
      if (code.startsWith(s)) return 1;
      if (words.every(w => d.includes(w) || code.includes(w))) return d.startsWith(words[0]) ? 2 : 3;
      return -1;
    };
    return items.map(it => [score(it), it]).filter(([k]) => k >= 0).sort((a, b) => a[0] - b[0] || String(a[1].code).localeCompare(String(b[1].code))).slice(0, 40).map(x => x[1]);
  }
  async function materialForm(r, line) {
    let item = line?.code ? { code: line.code, description: line.description, unit: line.unit } : null, free = !!line && !line.code;
    const m = modal(`<h2>Material</h2>
      <div data-find class="${free ? 'hidden' : ''}"><input class="search" name="q" placeholder="Search code or words" inputmode="search"><div class="list" data-items><div class="empty">Loading the item list</div></div></div>
      <div class="card" data-picked style="${item ? '' : 'display:none'}">${item ? `<b class="mono">${esc(item.code)}</b> ${esc(item.description)}` : ''}</div>
      <div data-free class="${free ? '' : 'hidden'}"><label class="field"><span class="lbl">Description</span><input name="desc" value="${esc(free ? line.description : '')}" placeholder="Shelf brackets, from Bunnings"></label></div>
      <button class="btn ghost sm" data-act="free">${free ? 'Search the item list' : 'Not on the list: free line'}</button>
      <div class="row"><label class="field" style="flex:1"><span class="lbl">Quantity</span><input type="number" name="qty" min="0" step="any" inputmode="decimal" value="${line ? esc(line.qty) : ''}"></label>
        <label class="field" style="flex:1"><span class="lbl">Unit</span><input name="unit" value="${esc(line?.unit || item?.unit || '')}" placeholder="each"></label></div>
      ${buttons(line)}`);
    const items = await loadItems();
    const list = $('[data-items]', m), inp = $('[name=q]', m);
    let shown = [];
    const draw = () => {
      shown = searchItems(items, inp.value);
      list.innerHTML = !items.length ? '<div class="empty">Item list not on this phone yet. Needs signal once, or use a free line.</div>'
        : !inp.value.trim() ? '<div class="small muted" style="padding:.4rem 0">Type a code or a few words</div>'
        : shown.map((it, i) => `<button class="item" data-i="${i}"><span class="num mono" style="min-width:5.5em">${esc(it.code)}</span><span>${esc(it.description)}</span><span class="sp"></span><span class="small muted">${esc(it.unit)}</span></button>`).join('') || '<div class="empty">No item matches</div>';
    };
    inp.oninput = draw; draw(); if (!free) setTimeout(() => inp.focus(), 50);
    m.onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.i != null) {
        item = shown[+b.dataset.i]; const pk = $('[data-picked]', m);
        pk.style.display = ''; pk.innerHTML = `<b class="mono">${esc(item.code)}</b> ${esc(item.description)}`;
        $('[name=unit]', m).value = item.unit || ''; $('[name=qty]', m).focus(); return;
      }
      if (b.dataset.act === 'free') {
        free = !free; $('[data-find]', m).classList.toggle('hidden', free); $('[data-free]', m).classList.toggle('hidden', !free);
        $('[data-picked]', m).style.display = !free && item ? '' : 'none'; b.textContent = free ? 'Search the item list' : 'Not on the list: free line'; return;
      }
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'save') return;
      const msg = $('.msg', m), qty = num($('[name=qty]', m).value), unit = $('[name=unit]', m).value.trim();
      if (!(qty > 0)) return msg.textContent = 'Enter the quantity';
      const base = { ...(line ? { id: line.id } : {}), kind: 'material', worker_id: null, name: null, trade: null, qty, unit };
      if (free) {
        const d = $('[name=desc]', m).value.trim(); if (!d) return msg.textContent = 'Describe the material';
        return saveLine(r.id, { ...base, code: null, description: d });
      }
      if (!item) return msg.textContent = 'Pick an item, or use a free line';
      saveLine(r.id, { ...base, code: item.code, description: item.description || '' });
    };
  }
  function plantForm(r, line) {
    let unit = line?.unit === 'loads' ? 'loads' : 'h';
    const m = modal(`<h2>Plant and cartage</h2>
      <label class="field"><span class="lbl">Description</span><input name="desc" value="${esc(line?.description || '')}" placeholder="Digger 1.7 t, or truck to the tip"></label>
      ${chipRow('data-unit', [['h', 'Hours'], ['loads', 'Loads']], unit)}
      <label class="field"><span class="lbl">How many</span><input type="number" name="qty" min="0" step="0.25" inputmode="decimal" value="${line ? esc(line.qty) : ''}"></label>
      ${buttons(line)}`);
    m.onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.closest('[data-unit]')) { unit = b.dataset.k; return press($('[data-unit]', m), unit); }
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'save') return;
      const msg = $('.msg', m), d = $('[name=desc]', m).value.trim(), qty = num($('[name=qty]', m).value);
      if (!d) return msg.textContent = 'Describe the plant or cartage';
      if (!(qty > 0)) return msg.textContent = unit === 'h' ? 'Enter the hours' : 'Enter the loads';
      saveLine(r.id, { ...(line ? { id: line.id } : {}), kind: 'plant', worker_id: null, name: null, trade: null, code: null, description: d, qty, unit });
    };
  }

  // ---------------------------------------------------------------- photos and the signature image
  // the signature is stored like a photo (store.putPhoto) and is never listed among the photos
  // the photos this phone holds (own = app.dw.photos of the report): no network
  function localPhotos(r, own) {
    return own.filter(p => p.path !== r.signature_path).map(p => ({ id: p.id, url: p.blob ? URL.createObjectURL(p.blob) : '', local: !p.uploaded, paper: !!p.is_paper_copy }));
  }
  // the photo rows the server holds that are not in have (taken on another phone), with a link to each file: needs signal
  async function remoteRows(r, have) {
    const { data } = await sb.from('tt_daywork_photos').select('id,path,is_paper_copy').eq('daywork_id', r.id);
    return (data || []).filter(row => row.path !== r.signature_path && !have.some(p => p.id === row.id));
  }
  async function remotePhotos(r, have) {
    const out = [];
    for (const row of await remoteRows(r, have)) {
      const { data: s } = await sb.storage.from('tt-daywork').createSignedUrl(row.path, 3600);
      if (s?.signedUrl) out.push({ id: row.id, url: s.signedUrl, paper: !!row.is_paper_copy });
    }
    return out;
  }
  // a promise that gives up after ms and answers the fallback: a form never hangs on a weak signal
  const within = (promise, ms, fallback) => Promise.race([promise.catch(() => fallback), new Promise(res => setTimeout(() => res(fallback), ms))]);
  async function signatureUrl(r) {
    const p = (await app.dw.photos(r.id)).find(x => x.path === r.signature_path);
    if (p?.blob) return URL.createObjectURL(p.blob);
    const { data } = await sb.storage.from('tt-daywork').createSignedUrl(r.signature_path, 3600);
    return data?.signedUrl || null;
  }
  function pickImage(onBlob) {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*';
    inp.onchange = async () => { const f = inp.files[0]; if (f) onBlob(await shrinkImage(f, 1600)); };
    inp.click();
  }
  function addPhoto(r) {
    pickImage(async (blob) => {
      try { await app.dw.putPhoto(await app.dw.get(r.id), blob); syncNow(); paint(); }
      catch (e) { toast(e.message === 'locked' ? 'Work finished: this report is locked.' : 'Photo not saved: ' + e.message); }
    });
  }

  // ---------------------------------------------------------------- sign on the phone
  function qvHtml(v) {
    return `<span class="lbl">Daywork ${esc(v.number)}</span><h2 style="margin-top:.2rem">${esc(v.description)}</h2>
      <div class="small muted">${esc(v.job)}, ${dateText(v.date)}<br>Recorded by ${esc(v.recordedBy)}. Asked by ${esc(v.askedBy)}.</div>
      ${v.lines.length ? `<table style="margin:.6rem 0">${v.lines.map(l => `<tr><td class="muted">${KIND_SHORT[l.kind]}</td><td>${esc(l.label)}</td><td class="n">${esc(fmtQty(l.qty, l.unit))}</td></tr>`).join('')}</table>`
        : '<p class="small muted" style="margin:.6rem 0">No lines yet. The hours, materials and plant are recorded as the work is done.</p>'}
      <p class="small" style="margin:.4rem 0 .8rem">${esc(D.GO_AHEAD_TEXT)}</p>`;
  }
  // The client signs what the pad shows: the pad shows the newest copy on the phone (shown), and Save signs only if the
  // report still is that copy. A report that changed while the pad was open (a sync brought an edit) is shown again
  // with a note and a clear box, and nothing is signed.
  async function signPad(r) {
    st.tab = 'q'; await paint();                                 // never the Prices tab behind or after the pad
    let shown = await app.dw.get(r.id);
    if (!shown || !D.canSign(shown)) return toast('This report cannot be signed: check it first.');
    if ($('.dwsign')) return;                                    // a second tap on Sign: the pad is already open
    const el = document.createElement('div'); el.className = 'dwsign';
    el.innerHTML = `<div class="in"><div data-view>${qvHtml(qv(shown))}</div>
      <label class="field"><span class="lbl">Name of the person signing</span><input name="signer" autocomplete="name"></label>
      <div class="row"><span class="lbl">Sign in the box</span><span class="sp"></span><button class="btn ghost sm" data-act="clear">Clear</button></div>
      <canvas class="dwpad" aria-label="Signature pad"></canvas>
      <div class="msg"></div>
      <div class="row"><button class="btn" data-act="save" style="flex:1">Save signature</button><button class="btn ghost" data-act="cancel">Cancel</button></div></div>`;
    document.body.appendChild(el);
    const c = $('canvas', el), g = c.getContext('2d');
    let drawn = false, last = null;
    const setup = () => {
      const w = c.clientWidth, h = c.clientHeight, k = window.devicePixelRatio || 1;
      c.width = Math.round(w * k); c.height = Math.round(h * k); g.setTransform(k, 0, 0, k, 0, 0);
      g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);                         // white background, so the PNG is not transparent
      g.strokeStyle = '#111'; g.fillStyle = '#111'; g.lineWidth = 2.4; g.lineCap = 'round'; g.lineJoin = 'round'; drawn = false;
    };
    setup();
    const at = (e) => { const b = c.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
    c.addEventListener('pointerdown', (e) => { e.preventDefault(); c.setPointerCapture?.(e.pointerId); last = at(e); g.beginPath(); g.arc(last.x, last.y, 1.2, 0, Math.PI * 2); g.fill(); drawn = true; });
    c.addEventListener('pointermove', (e) => { if (!last) return; e.preventDefault(); const p = at(e); g.beginPath(); g.moveTo(last.x, last.y); g.lineTo(p.x, p.y); g.stroke(); last = p; });
    const end = () => { last = null; };
    c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end); c.addEventListener('pointerleave', end);
    el.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'cancel') return el.remove();
      if (b.dataset.act === 'clear') return setup();
      if (b.dataset.act !== 'save') return;
      const msg = $('.msg', el), name = $('[name=signer]', el).value.trim();
      if (!name) return msg.textContent = 'Enter the name of the person signing';
      if (!drawn) return msg.textContent = 'Sign in the box';
      b.disabled = true;
      try {
        const cur = await app.dw.get(r.id);
        if (!cur || !D.canSign(cur)) { el.remove(); paint(); return toast('This report is already signed or closed.'); }
        if (cur.edited_at !== shown.edited_at) {                   // not the report the pad showed: show it, sign nothing
          shown = cur;
          $('[data-view]', el).innerHTML = qvHtml(qv(shown));
          setup(); b.disabled = false; el.scrollTop = 0;
          return msg.textContent = 'This report changed. Check it again.';
        }
        const blob = await new Promise(res => c.toBlob(res, 'image/png'));
        const photo = await app.dw.putPhoto(cur, blob);           // first, while the report is still open
        // signed_view here: which lines the signing saw, until the server's own record comes down with the next pull
        await app.dw.put({ ...cur, state: 'signed', sign_method: 'phone', signed_name: name, signed_at: nowIso(), signature_path: photo.path, signed_view: { line_ids: cur.lines.map(l => l.id) } });
        st.ack.delete(r.id); el.remove(); syncNow(); paint(); toast('Go-ahead signed. Add the lines as the work goes.');
      } catch (err) { b.disabled = false; msg.textContent = err.message === 'locked' ? 'This report is already signed.' : 'Not saved: ' + err.message; }
    };
  }

  // ---------------------------------------------------------------- signed on paper
  async function paperForm(r) {
    st.tab = 'q'; await paint();                                 // never the Prices tab behind the form
    const own = await app.dw.photos(r.id);                         // this phone first; the server gets 2 seconds to answer
    const hasPaper = own.some(p => p.is_paper_copy) || await within(remoteRows(r, own).then(rows => rows.some(x => x.is_paper_copy)), 2000, false);
    let blob = null;
    const m = modal(`<h2>Signed on paper</h2>
      <p class="small muted">Take a photo of the signed sheet, then enter the name on it. That is the go-ahead: what was asked for is fixed, lines can be added until Work finished.</p>
      <div class="row" style="margin:.6rem 0"><button class="btn ghost" data-act="shot">Photo of the signed sheet</button><span class="small" data-state>${hasPaper ? 'A paper copy photo is already on the report' : 'No photo yet'}</span></div>
      <label class="field"><span class="lbl">Name of the person who signed</span><input name="signer"></label>
      <label class="field"><span class="lbl">Signed on</span><input type="date" name="date" value="${todayYmd()}" max="${todayYmd()}"></label>
      <div class="msg"></div>
      <div class="row"><button class="btn" data-act="save">Mark signed</button><button class="btn ghost" data-act="close">Cancel</button></div>`);
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act === 'shot') return pickImage((x) => { blob = x; $('[data-state]', m).textContent = 'Photo taken'; });
      if (b.dataset.act !== 'save') return;
      const msg = $('.msg', m), name = $('[name=signer]', m).value.trim(), d = $('[name=date]', m).value;
      if (!blob && !hasPaper) return msg.textContent = 'Take the photo of the signed sheet first';
      if (!name) return msg.textContent = 'Enter the name on the sheet';
      if (!d) return msg.textContent = 'Pick the date';
      try {
        const cur = await app.dw.get(r.id);
        if (!cur || !D.canSign(cur)) { closeModal(); paint(); return toast('This report is already signed or closed.'); }
        if (blob) await app.dw.putPhoto(cur, blob, true);
        const signedAt = d === todayYmd() ? nowIso() : new Date(Date.parse(`${d}T12:00:00-10:00`)).toISOString();
        await app.dw.put({ ...cur, state: 'signed', sign_method: 'paper', signed_name: name, signed_at: signedAt, signature_path: null, signed_view: { line_ids: cur.lines.map(l => l.id) } });
        st.ack.delete(r.id); closeModal(); syncNow(); paint(); toast('Go-ahead signed on paper. Add the lines as the work goes.');
      } catch (err) { msg.textContent = err.message === 'locked' ? 'This report is already signed.' : 'Not saved: ' + err.message; }
    };
  }

  // ---------------------------------------------------------------- send for approval (needs signal)
  async function sendForm(r) {
    st.tab = 'q'; await paint();                                 // never the Prices tab behind the form
    const known = sup() ? (app.allJobs || []).find(j => j.id === r.job_id)?.client_email : null;   // workers cannot read client_email
    let last = ''; try { last = localStorage.getItem('dw_email_' + r.job_id) || ''; } catch {}
    const m = modal(`<h2>Send for approval</h2>
      <p class="small muted">The client gets an email with a link. The link shows what was asked for, any lines recorded so far, and an Approve button for the go-ahead. It works once. Needs signal.</p>
      <label class="field"><span class="lbl">Client email</span><input type="email" name="email" inputmode="email" autocomplete="email" value="${esc(known || last)}" placeholder="name@example.com"></label>
      <div class="msg"></div>
      <div class="row"><button class="btn" data-act="go">Make the link and open mail</button><button class="btn ghost" data-act="close">Cancel</button></div>`);
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'go') return;
      const msg = $('.msg', m), email = $('[name=email]', m).value.trim();
      if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) return msg.textContent = 'Check the email address';
      b.disabled = true; msg.textContent = '';
      const res = await syncNow();                                // the report and its lines go up first
      const stuck = (await app.dw.failed()).some(f => f.id === r.id);
      if (res?.offline) { b.disabled = false; return msg.textContent = 'No signal. Try again with signal.'; }
      if (stuck) { b.disabled = false; return msg.textContent = 'The server refused this report. Open it and check the message.'; }
      const { data: token, error } = await sb.rpc('tt_daywork_issue_token', { p_id: r.id });
      if (error || !token) { b.disabled = false; return msg.textContent = 'Could not make the link: ' + (error?.message || 'no answer'); }
      try { localStorage.setItem('dw_email_' + r.job_id, email); } catch {}
      const cur = await app.dw.get(r.id);
      if (cur && cur.state === 'draft') await save({ ...cur, state: 'sent' });
      const v = qv(cur || r), link = APPROVE_URL + token;
      const body = [`Daywork ${v.number}`, `Job: ${v.job}`, `Date: ${dateText(v.date)}`, `Asked by: ${v.askedBy}`, `Extra: ${v.description}`, '',
        ...v.lines.map(l => `${KIND_SHORT[l.kind]}: ${l.label}, ${fmtQty(l.qty, l.unit)}`), '',
        'Please give the go-ahead for this extra work here:', link, '', 'Thank you,', `${app.me.name.split(' ')[0]}, CIBS`].join('\n');
      const href = `mailto:${email}?subject=${encodeURIComponent('Daywork ' + v.number)}&body=${encodeURIComponent(body)}`;
      const done = modal(`<h2>Link made</h2><p class="small">Daywork ${esc(v.number)} is sent for approval to ${esc(email)}.</p>
        <p class="small muted" style="word-break:break-all">${esc(link)}</p>
        <div class="row" style="margin-top:.8rem;flex-wrap:wrap"><a class="btn" href="${esc(href)}" data-act="mail">Open mail</a><button class="btn ghost" data-act="copy">Copy link</button><button class="btn ghost" data-act="close">Close</button></div>`);
      done.onclick = async (ev) => {
        const x = ev.target.closest('[data-act]'); if (!x) return;
        if (x.dataset.act === 'copy') { try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { toast('Copy did not work: hold the link to copy it'); } }
        if (x.dataset.act === 'close') closeModal();
      };
      if (!DEMO) location.href = href;                           // opens the phone's mail app; the demo does not leave the page
      paint();
    };
  }

  // ---------------------------------------------------------------- print
  // The sheet sits in #dwprint only while it prints: emptied after printing (afterprint) and on sign-out (reset), so a
  // priced sheet or the export summary never stays in the page for the next person on this phone.
  let printDone = null;
  function clearPrint() {
    if (printDone) { window.removeEventListener('afterprint', printDone); printDone = null; }
    document.body.classList.remove('dwprinting');
    const el = $('#dwprint'); if (el) el.innerHTML = '';
  }
  async function printHtml(html) {
    clearPrint();
    let el = $('#dwprint'); if (!el) { el = document.createElement('div'); el.id = 'dwprint'; document.body.appendChild(el); }
    el.innerHTML = html;
    await Promise.all($$('img', el).map(i => (i.complete ? 0 : new Promise(res => { i.onload = i.onerror = res; }))));
    document.body.classList.add('dwprinting');
    printDone = clearPrint;
    window.addEventListener('afterprint', printDone);
    window.print();
  }
  // the go-ahead: signed under what was asked for, before (or while) the quantities are recorded below it
  const sigBox = () => `<p class="pvnote">${esc(D.GO_AHEAD_TEXT)}</p>
    <div class="pvsig"><div class="box">Signature</div><div class="box">Name<br><br><br>Date</div></div>`;
  // the quantities view (everyone); priced (supervisor only) adds the rates and amounts of the saved prices and the totals
  async function printReport(r, priced) {
    const v = qv(r), sigUrl = r.signature_path ? await signatureUrl(r) : null;
    let money = null;
    if (priced && sup()) {
      money = st.price?.reportId === r.id ? st.price : null;
      if (!money) return toast('Open the Prices tab first');
    }
    const rows = D.KINDS.map(k => {
      const ls = r.lines.filter(l => l.kind === k);
      if (!ls.length) return `<tr><td>${KIND_SHORT[k]}</td><td class="muted">none</td><td></td>${money ? '<td></td><td></td>' : ''}</tr>`;
      return ls.map(l => {
        const p = money && D.priceIsCurrent(l, money.saved[l.id]) ? money.saved[l.id] : null;   // a price saved for another quantity does not count
        const rate = money && p && (l.kind === 'crew' || l.kind === 'material') ? fmtMoney(p.charge_rate) : '';
        return `<tr><td>${KIND_SHORT[k]}</td><td>${esc(lineLabel(l))}${D.addedAfterGoAhead(r, l) ? ' <small>(after go-ahead)</small>' : ''}</td><td class="n">${esc(fmtQty(l.qty, l.unit))}</td>${money ? `<td class="n">${rate}</td><td class="n">${p ? fmtMoney(p.line_total) : 'not priced'}</td>` : ''}</tr>`;
      }).join('');
    }).join('');
    let tot = '';
    if (money) {
      try {
        const t = D.totals(r.lines, money.saved, money.settings), pct = r2(Number(money.settings.vat) * 100);
        tot = `<tr><td colspan="4" class="n">Total excl VAT</td><td class="n">${fmtMoney(t.excl)}</td></tr><tr><td colspan="4" class="n">VAT ${pct}%</td><td class="n">${fmtMoney(t.vat)}</td></tr>
          <tr><td colspan="4" class="n"><b>Total incl VAT</b></td><td class="n"><b>${fmtMoney(t.incl)}</b></td></tr>${t.unpriced ? `<tr><td colspan="5">${t.unpriced} line${t.unpriced > 1 ? 's' : ''} not priced yet, or changed since priced</td></tr>` : ''}`;
      } catch { tot = '<tr><td colspan="5">VAT missing in settings</td></tr>'; }
    }
    const signed = v.signed ? `<p class="pvnote">${esc(D.GO_AHEAD_TEXT)}</p><div class="pvsig"><div class="box">${sigUrl ? `<img src="${esc(sigUrl)}" alt="Signature">` : 'Signature'}</div>
        <div class="box">Go-ahead signed by <b>${esc(v.signed.name)}</b><br>${when(v.signed.at)}<br>(${METHOD[v.signed.method] || ''})</div></div>` : sigBox();
    const status = r.state === 'done' || r.state === 'invoiced' ? 'Work finished' : r.state === 'signed' ? 'Work running: quantities so far' : '';
    printHtml(`<div class="pv">
      <div class="pvtop"><div class="brand">CIBS</div><div style="text-align:right"><b>DAYWORK ${esc(v.number)}</b><br>${esc(v.job)}<br>${dateText(v.date)}</div></div>
      <p><b>Recorded by:</b> ${esc(v.recordedBy)} &nbsp;&nbsp; <b>Asked by:</b> ${esc(v.askedBy)}</p>
      <p><b>Extra:</b> ${esc(v.description)}</p>
      ${signed}
      ${status ? `<p><b>${status}</b></p>` : ''}
      <table><tr><th>Kind</th><th>Work, item</th><th class="n">Quantity</th>${money ? '<th class="n">Rate</th><th class="n">Amount</th>' : ''}</tr>${rows}${tot}</table></div>`);
  }
  function blankHtml() {
    const ruled = (cols, n) => `<table class="pvblank"><tr>${cols.map(c => `<th style="width:${c[1]}">${c[0]}</th>`).join('')}</tr>${Array.from({ length: n }, () => `<tr>${cols.map(() => '<td></td>').join('')}</tr>`).join('')}</table>`;
    return `<div class="pv">
      <div class="pvtop"><div class="brand">CIBS</div><div style="text-align:right"><b>DAYWORK</b><br>No. ______________</div></div>
      <p class="pvfill">Job ________________________________ &nbsp; Date ______________</p>
      <p class="pvfill">Recorded by ____________________ &nbsp; Asked by ____________________ (on site / by phone / by message)</p>
      <p class="pvfill">Extra asked for ____________________________________________________________</p>
      <p class="pvfill">____________________________________________________________________________</p>
      ${sigBox()}
      <h3>Crew</h3>${ruled([['Name', '50%'], ['Trade', '30%'], ['Hours', '20%']], 6)}
      <h3>Subcontractors</h3>${ruled([['Firm and trade', '50%'], ['People', '20%'], ['Hours or lump', '30%']], 4)}
      <h3>Materials</h3>${ruled([['Code', '18%'], ['Description', '52%'], ['Quantity', '15%'], ['Unit', '15%']], 6)}
      <h3>Plant and cartage</h3>${ruled([['Description', '70%'], ['Hours or loads', '30%']], 3)}</div>`;
  }

  // ---------------------------------------------------------------- supervisor: prices (online only)
  const needsCost = (l, retail) => l.kind === 'sub' || l.kind === 'plant' || (l.kind === 'material' && (!l.code || retail[l.code] == null));
  function costOf(l) {
    const typed = st.costs[l.id];
    if (typed != null) return num(typed);
    const p = st.price?.saved[l.id];
    return p?.cost != null ? Number(p.cost) : NaN;
  }
  // a material code with no retail on the list is priced like a free line (cost x the SOURCED factor)
  function priceFor(l) {
    const { settings, retail } = st.price;
    const nc = needsCost(l, retail), cost = costOf(l);
    if (nc && !Number.isFinite(cost)) return null;
    const line = nc ? { ...l, cost, ...(l.kind === 'material' ? { code: null } : {}) } : l;
    return D.priceLine(line, settings, retail);
  }
  // the unit of a free material line is typed by a worker: costUnit is text, always escaped where it is rendered
  const costUnit = (l) => (l.unit === 'lump' ? 'Amount' : l.unit === 'h' ? 'Cost per hour' : l.unit === 'loads' ? 'Cost per load' : `Cost per ${l.unit || 'unit'}`);
  const basis = (l) => (l.kind === 'crew' ? (l.trade === 'labourer' ? 'Labourer rate' : 'Builder rate') : 'Retail');
  async function pricesHtml(r) {
    if (!sup()) return '';
    const codes = [...new Set(r.lines.filter(l => l.kind === 'material' && l.code).map(l => l.code))], ids = r.lines.map(l => l.id);
    const [s, pl, pr] = await Promise.all([
      sb.from('tt_settings').select('key,value'),
      codes.length ? sb.from('tt_price_list').select('code,retail').in('code', codes) : { data: [] },
      ids.length ? sb.from('tt_daywork_prices').select('line_id,cost,charge_rate,line_total,basis').in('line_id', ids) : { data: [] },
    ]);
    if (s.error || pl.error || pr.error || !s.data) return '<div class="card">Prices need signal.</div>';
    st.price = { reportId: r.id, settings: Object.fromEntries(s.data.map(x => [x.key, x.value])),
      retail: Object.fromEntries((pl.data || []).filter(x => x.retail != null).map(x => [x.code, x.retail])), saved: Object.fromEntries((pr.data || []).map(x => [x.line_id, x])) };
    const frozen = r.state === 'invoiced' || r.state === 'void';
    if (!r.lines.length) return '<div class="card"><div class="empty">No lines to price</div></div>';
    const lines = D.KINDS.flatMap(k => r.lines.filter(l => l.kind === k));
    let tot;
    try {
      const t = D.totals(r.lines, st.price.saved, st.price.settings), pct = r2(Number(st.price.settings.vat) * 100), stale = staleCount(r.lines, st.price.saved);
      tot = `<table><tr><td>Total excl VAT</td><td class="n">${fmtMoney(t.excl)}</td></tr><tr><td>VAT ${pct}%</td><td class="n">${fmtMoney(t.vat)}</td></tr>
        <tr class="tot"><td>Total incl VAT</td><td class="n">${fmtMoney(t.incl)}</td></tr></table>
        ${t.unpriced ? `<p class="small" style="margin-top:.4rem"><span class="tag">${unpricedText(t.unpriced, stale)}</span></p>` : ''}`;
    } catch { tot = '<p class="msg">VAT missing in settings (tt_settings key vat).</p>'; }
    return `<div class="card" style="padding:.3rem 1rem">${lines.map(l => priceRow(l, frozen)).join('')}</div>
      <div class="card">${tot}<p class="small muted" style="margin-top:.4rem">Totals count saved prices only, and only while they fit the line as it is now. The client and the crew never see this tab.</p></div>
      <div class="row" style="margin:.4rem 0">${frozen ? `<span class="small muted">${r.state === 'invoiced' ? 'Invoiced: prices are locked.' : 'Void.'}</span>` : '<button class="btn sm" data-act="saveall">Save all</button>'}<span class="sp"></span><button class="btn ghost sm" data-act="printp">Print priced</button></div>`;
  }
  function priceRow(l, frozen) {
    const nc = needsCost(l, st.price.retail), p = priceFor(l), saved = st.price.saved[l.id];
    // saved for this very line (D.priceIsCurrent: the basis and quantity x rate) and equal to what Save would write now
    const same = saved && p && D.priceIsCurrent(l, saved) && Number(saved.line_total) === p.line_total && Number(saved.charge_rate) === p.charge_rate;
    const status = !saved ? '<span class="tag">not priced</span>' : same || frozen ? '<span class="tag ok">saved</span>' : '<span class="tag red">changed, save again</span>';
    const cost = st.costs[l.id] ?? (saved?.cost ?? '');
    return `<div class="dwprice" data-pl="${esc(l.id)}">
      <div class="row"><span class="small muted" style="min-width:4.5em">${KIND_SHORT[l.kind]}</span><span>${esc(lineLabel(l))}</span><span class="sp"></span><b class="mono">${esc(fmtQty(l.qty, l.unit))}</b></div>
      <div class="row small" style="margin-top:.3rem">
        ${nc ? `<label class="row" style="gap:.4rem"><span class="muted">${l.kind === 'material' && l.code ? 'No retail. ' : ''}${esc(costUnit(l))}</span><input data-cost="${esc(l.id)}" inputmode="decimal" value="${esc(cost)}" ${frozen ? 'disabled' : ''}></label>` : `<span class="muted">${basis(l)}</span>`}
        <span class="sp"></span><span class="mono" data-rate>${p ? '@ ' + fmtMoney(p.charge_rate) : ''}</span><b class="mono" data-amt>${p ? fmtMoney(p.line_total) : '-'}</b></div>
      <div class="row small" style="margin-top:.3rem">${status}<span class="sp"></span>${frozen ? '' : `<button class="btn sm" data-price="${esc(l.id)}">Save</button>`}</div></div>`;
  }
  function wirePrices(r) {
    $$('[data-cost]', sec()).forEach(inp => {
      inp.oninput = () => {
        st.costs[inp.dataset.cost] = inp.value;
        const l = r.lines.find(x => x.id === inp.dataset.cost), row = inp.closest('[data-pl]'), p = l && priceFor(l);
        $('[data-rate]', row).textContent = p ? '@ ' + fmtMoney(p.charge_rate) : '';
        $('[data-amt]', row).textContent = p ? fmtMoney(p.line_total) : '-';
      };
    });
  }
  // lineIds: the lines to price, or null for all. The rows are built after the sync from the report as the phone holds it
  // then, never from the copy the screen was drawn with: a price is saved for the line as it is now, with its basis.
  async function savePrices(reportId, lineIds) {
    const mine = () => sup() && st.price && st.price.reportId === reportId;
    if (!mine()) return;
    document.activeElement?.blur?.();
    const res = await syncNow();                                   // the lines must be on the server first
    if (!mine()) return;
    if (res?.offline) return toast('Prices need signal');
    if ((await app.dw.failed()).some(f => f.id === reportId)) return toast('The server refused this report. Check it first.');
    const cur = await app.dw.get(reportId);
    if (!cur || !mine()) return;
    const ids = lineIds || cur.lines.map(l => l.id), rows = [];
    for (const id of ids) {
      const l = cur.lines.find(x => x.id === id), p = l && priceFor(l); if (!p) continue;
      rows.push({ line_id: id, cost: needsCost(l, st.price.retail) ? costOf(l) : null, charge_rate: p.charge_rate, line_total: p.line_total, basis: D.priceBasis(l), priced_by: app.me.id });
    }
    if (!rows.length) return toast(ids.length === 1 ? 'Enter the cost first' : 'Nothing to price yet: enter the costs');
    const { error } = await sb.from('tt_daywork_prices').upsert(rows);
    if (error) return toast('Prices not saved: ' + error.message);
    for (const x of rows) delete st.costs[x.line_id];
    toast(rows.length === 1 ? 'Price saved' : `${rows.length} prices saved`);
    paint();
  }

  // ---------------------------------------------------------------- supervisor: void, copy
  // a draft or sent report is voided through the store; a signed or invoiced one only online (the store keeps it locked)
  // The supervisor's steps on a report whose header is frozen: void, reopen (done > signed), invoiced. Online only.
  // Only the state is sent: with an edited_at from this phone's clock, a clock behind the phone that signed would make the
  // database skip the update as an older version. (On a reopen the database itself stamps edited_at, so the phones take it.)
  async function setLockedState(r, state) {
    const { data, error } = await sb.from('tt_daywork').update({ state }).eq('id', r.id).select('id,state');
    if (error) return error.message;
    if (!data || !data.length) return 'not changed on the server';
    return null;
  }
  function voidForm(r) {
    if (!sup()) return;
    const m = modal(`<h2>Void daywork ${esc(r.number)}?</h2>
      <p class="small muted">It stays in the list as void and is never invoiced. To correct it, Copy makes a new draft with a new number.</p>
      <div class="msg"></div>
      <div class="row"><button class="btn red" data-act="yes">Void</button><button class="btn ghost" data-act="close">Keep</button></div>`);
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'yes') return;
      const cur = await app.dw.get(r.id);
      if (D.headerOpen(cur)) { if (await save({ ...cur, state: 'void' })) { closeModal(); paint(); } return; }
      b.disabled = true;
      const res = await syncNow();
      if (res?.offline) { b.disabled = false; return $('.msg', m).textContent = 'Voiding a signed report needs signal'; }
      const err = await setLockedState(cur, 'void');
      if (err) { b.disabled = false; return $('.msg', m).textContent = 'Not voided: ' + err; }
      await syncNow(); closeModal(); paint(); toast('Voided');
    };
  }
  // Work finished: the recorder or the supervisor closes the lines; from here Iro prices and invoices
  async function finishWork(r) {
    const cur = await app.dw.get(r.id);
    if (!cur || !D.canFinish(cur)) return toast('Add at least one line first.');
    const n = cur.lines.length;
    const m = modal(`<h2>Work finished?</h2>
      <p class="small muted">Daywork ${esc(cur.number)} has ${n} line${n > 1 ? 's' : ''}. They lock now and the report goes to Iro for the invoice. Only Iro can reopen it.</p>
      <div class="row" style="margin-top:.8rem"><button class="btn" data-act="yes">Work finished</button><button class="btn ghost" data-act="close">Not yet</button></div>`);
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act !== 'yes') return;
      const latest = await app.dw.get(r.id);
      if (!latest || !D.canFinish(latest)) { closeModal(); paint(); return toast('This report changed. Check it again.'); }
      if (await save(D.finishReport(latest))) { closeModal(); paint(); toast('Work finished. The lines are locked.'); }
    };
  }
  async function reopenReport(r) {
    if (!sup()) return;
    const res = await syncNow();
    if (res?.offline) return toast('Reopening needs signal');
    const err = await setLockedState(r, 'signed');
    if (err) return toast('Not reopened: ' + err);
    await syncNow(); paint(); toast('Reopened: lines can be changed again');
  }
  async function copyReport(r) {
    if (!sup()) return;
    const job = jobOf(r), existing = (await app.dw.list()).map(x => x.number);
    let n = D.newReport({ jobId: r.job_id, jobNumber: job.number, recordedBy: app.me.id, recorderName: app.me.name, tag: workerTag(app.me.name), date: r.work_date, askedBy: r.asked_by, description: r.description, existing });
    for (const l of r.lines) { const { id, daywork_id, sort, ...rest } = l; n = D.addLine(n, rest); }
    if (await save(n)) { toast('Copied to ' + n.number); open(n.id); }
  }

  // ---------------------------------------------------------------- supervisor: export for the invoice, mark invoiced
  async function exportFlow() {
    if (!sup()) return;
    await syncNow();
    const ready = (await app.dw.list()).filter(r => r.state === 'done' && !r.deleted);      // finished work only, never a running extra
    const byJob = {}; for (const r of ready) (byJob[r.job_id] ||= []).push(r);
    const jobs = Object.keys(byJob);
    if (!jobs.length) {
      return modal('<h2>Export</h2><p class="small muted">No finished report is waiting for an invoice. A running extra shows up here once Work finished is tapped.</p><div class="row" style="margin-top:.8rem"><button class="btn ghost" data-close>Close</button></div>')
        .onclick = (e) => { if (e.target.closest('[data-close]')) closeModal(); };
    }
    const m = modal(`<h2>Export for the invoice</h2><p class="small muted">Finished reports not invoiced yet. Pick the job.</p>
      <div class="list">${jobs.map(id => { const j = jobOf(byJob[id][0]); return `<button class="item" data-job="${esc(id)}"><span class="num">${esc(j.number)}</span><span>${esc(j.name)}</span><span class="sp"></span><span class="small muted">${byJob[id].length} report${byJob[id].length > 1 ? 's' : ''}</span></button>`; }).join('')}</div>
      <div class="row" style="margin-top:.8rem"><button class="btn ghost" data-act="close">Close</button></div>`);
    m.onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.job) return exportJob(byJob[b.dataset.job]);
    };
  }
  // the A4 summary that goes with the export (supervisor only): one row per exported report, then the totals of them all
  function summaryHtml(reps, prices, settings) {
    const job = jobOf(reps[0]), all = D.totals(reps.flatMap(r => r.lines), prices, settings), pct = r2(Number(settings.vat) * 100);
    const row = (r) => `<tr><td>${esc(r.number)}</td><td>${dateText(r.work_date)}</td><td>${esc(r.description || '')}</td><td class="n">${fmtMoney(D.totals(r.lines, prices, settings).excl)}</td></tr>`;
    return `<div class="pv">
      <div class="pvtop"><div class="brand">CIBS</div><div style="text-align:right"><b>DAYWORK SUMMARY</b><br>${esc(`${job.number} ${job.name}`.trim())}<br>${dateText(todayYmd())}</div></div>
      <p>Finished daywork reports exported for the invoice: ${reps.length} report${reps.length > 1 ? 's' : ''}.</p>
      <table><tr><th>Report</th><th>Date</th><th>Extra</th><th class="n">Total excl VAT</th></tr>${reps.map(row).join('')}
        <tr><td colspan="3" class="n">Total excl VAT</td><td class="n">${fmtMoney(all.excl)}</td></tr>
        <tr><td colspan="3" class="n">VAT ${pct}%</td><td class="n">${fmtMoney(all.vat)}</td></tr>
        <tr><td colspan="3" class="n"><b>Total incl VAT</b></td><td class="n"><b>${fmtMoney(all.incl)}</b></td></tr></table></div>`;
  }
  async function exportJob(reps) {
    if (!sup()) return;
    const lines = reps.flatMap(r => r.lines), ids = lines.map(l => l.id);
    const [pr, se] = await Promise.all([
      ids.length ? sb.from('tt_daywork_prices').select('line_id,cost,charge_rate,line_total,basis').in('line_id', ids) : { data: [], error: null },
      sb.from('tt_settings').select('key,value'),
    ]);
    if (pr.error || !pr.data || se.error || !se.data) return toast('Export needs signal');
    const prices = Object.fromEntries(pr.data.map(p => [p.line_id, p])), settings = Object.fromEntries(se.data.map(x => [x.key, x.value]));
    // a line counts as priced only while its saved price still fits the line as it is now (D.priceIsCurrent), as in invoiceCsv
    const unpriced = reps.map(r => [r, r.lines.filter(l => !D.priceIsCurrent(l, prices[l.id])).length, staleCount(r.lines, prices)]).filter(([, n]) => n);
    let csv = null;
    try { csv = D.invoiceCsv(reps, Object.fromEntries(reps.map(r => [r.id, r.lines])), prices); }
    catch (e) { if (e.message !== 'unpriced') throw e; }
    if (!csv || unpriced.length) {
      const n = unpriced.reduce((s, [, k]) => s + k, 0), stale = unpriced.reduce((s, [, , k]) => s + k, 0);
      return modal(`<h2>Export refused</h2><p class="small">${n} line${n > 1 ? 's are' : ' is'} not priced yet${stale ? ', or changed since the price was saved' : ''}:</p>
        <ul class="small" style="margin:.4rem 0 0 1.2rem">${unpriced.map(([r, k, c]) => `<li>${esc(r.number)}: ${unpricedText(k, c)}</li>`).join('')}</ul>
        <p class="small muted" style="margin-top:.5rem">Price every line in the Prices tab of each report${stale ? ' and save the changed ones again' : ''}, then export again.</p>
        <div class="row" style="margin-top:.8rem"><button class="btn ghost" data-close>Close</button></div>`).onclick = (e) => { if (e.target.closest('[data-close]')) closeModal(); };
    }
    const job = jobOf(reps[0]), name = `daywork-${job.number}-${todayYmd().slice(2).replace(/-/g, '')}.csv`;
    download(name, csv);
    const m = modal(`<h2>Exported</h2><p class="small">${reps.length} report${reps.length > 1 ? 's' : ''} in ${esc(name)}: ${reps.map(r => esc(r.number)).join(', ')}.</p>
      <p class="small muted" style="margin-top:.4rem">Import it into the Qontro invoice and print the summary, then mark the reports invoiced. Invoiced reports and their prices are locked.</p>
      <div class="msg"></div>
      <div class="row" style="margin-top:.8rem;flex-wrap:wrap"><button class="btn" data-act="inv">Mark invoiced</button><button class="btn dark" data-act="sum">Print summary</button><button class="btn ghost" data-act="again">Download again</button><button class="btn ghost" data-act="close">Not yet</button></div>`);
    const marked = new Set();                                      // reports already marked invoiced: a retry skips them
    m.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.act === 'close') return closeModal();
      if (b.dataset.act === 'again') return download(name, csv);
      if (b.dataset.act === 'sum') {
        if (!sup()) return;
        try { return await printHtml(summaryHtml(reps, prices, settings)); }
        catch (err) { if (err.message !== 'vat') throw err; return $('.msg', m).textContent = 'VAT missing in settings (tt_settings key vat).'; }
      }
      if (b.dataset.act !== 'inv') return;
      b.disabled = true;
      const errs = [];
      for (const r of reps) {
        if (marked.has(r.id)) continue;
        const err = await setLockedState(r, 'invoiced');
        if (err) errs.push(`${r.number}: ${err}`); else marked.add(r.id);
      }
      await syncNow();
      if (errs.length) { b.disabled = false; $('.msg', m).textContent = `Not marked: ${errs.join('; ')}.${marked.size ? ` ${marked.size} marked. Tap Mark invoiced to try the rest again.` : ''}`; return; }
      closeModal(); paint(); toast(`${reps.length} report${reps.length > 1 ? 's' : ''} marked invoiced`);
    };
  }

  // ---------------------------------------------------------------- supervisor: the extras line on Jobs > a job
  async function extrasLine(job) {
    if (!sup() || !app.dw) return '';
    const reports = (await app.dw.list()).filter(r => r.job_id === job.id && r.state !== 'void');
    if (!reports.length) return 'Extras: none recorded';
    // running = go-ahead signed, work going; finished = lines locked, to invoice; the amount is of the finished and invoiced ones
    const count = (s) => reports.filter(r => r.state === s).length;
    const signed = reports.filter(r => r.state === 'done' || r.state === 'invoiced'), waiting = count('draft') + count('sent');
    let txt = `Extras: ${count('signed')} running, ${count('done')} finished, ${count('invoiced')} invoiced, ${waiting} not signed`;
    if (signed.length) {
      const money = await loadMoney();
      if (!money) txt += '. Amount needs signal';
      else {
        try {
          let incl = 0, unp = 0;
          for (const r of signed) { const t = D.totals(r.lines, money.prices, money.settings); incl += t.incl; unp += t.unpriced; }
          txt += `. Finished and invoiced: ${fmtMoney(r2(incl))} incl${unp ? ` (${unp} line${unp > 1 ? 's' : ''} not priced)` : ''}`;
        } catch { txt += '. VAT missing in settings'; }
      }
    }
    return txt;
  }

  return { render, paint, home, reset: () => { home(); st.tok++; st.ack.clear(); st.costs = {}; st.price = null; st.money = undefined; crewNames = null; namesAt = 0; clearPrint(); }, extrasLine };
}
