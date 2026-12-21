/* RWUP Test Vehicle Logger - phone app.
 * One phone = one vehicle. Set up by opening the link from showPhoneLinks()
 * in the Apps Script, which looks like  .../#api=<script url>&code=<phone code>
 * Every entry is saved on the phone first (IndexedDB) and sent when there is signal.
 */
'use strict';

// ------------------------------------------------------------ storage

const LS = {
  get(k, d) { try { const v = localStorage.getItem('rwup_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('rwup_' + k, JSON.stringify(v)); }
};

const DB = (() => {
  let dbp;
  function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('rwup', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('queue', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('queue', mode); const s = t.objectStore('queue');
      const out = fn(s); t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error);
    });
  }
  return {
    put: ev => tx('readwrite', s => s.put(ev)),
    del: id => tx('readwrite', s => s.delete(id)),
    all: () => tx('readonly', s => s.getAll())
  };
})();

// ------------------------------------------------------------ setup from link

(function readLink() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('api') && h.get('code')) {
    LS.set('api', h.get('api')); LS.set('code', h.get('code'));
    history.replaceState(null, '', location.pathname);
  }
})();

let config = LS.get('config', null);
let local = LS.get('local', { open: null, charge: null, lastOdo: null, driver: '' });
let log = LS.get('log', []);
let sending = false;

function saveLocal() { LS.set('local', local); }
function addLog(text, cls) { log.unshift({ t: new Date().toISOString(), text, cls: cls || '' }); log = log.slice(0, 40); LS.set('log', log); }

// ------------------------------------------------------------ server

async function api(body, timeoutMs) {
  const url = LS.get('api', ''), code = LS.get('code', '');
  if (!url || !code) throw new Error('Phone not set up');
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs || 60000);
  try {
    // text/plain body keeps this a "simple" request, which Apps Script accepts cross-origin.
    const r = await fetch(url, { method: 'POST', body: JSON.stringify(Object.assign({ code }, body)), signal: ctl.signal, redirect: 'follow' });
    const j = await r.json();
    if (!j.ok) throw Object.assign(new Error(j.error || 'Server error'), { server: true });
    return j;
  } finally { clearTimeout(t); }
}

async function loadConfig() {
  try {
    const j = await api({ action: 'config' }, 20000);
    config = j.config; LS.set('config', config);
    // Trust server state only when nothing is waiting to send.
    if ((await DB.all()).length === 0 && j.config.state) adoptServerState(j.config.state);
  } catch (e) { if (!config) throw e; }
}

function adoptServerState(s) {
  local.open = s.open ? { condition: s.open.condition, load: s.open.load, tags: s.open.tags || {}, driver: s.open.driver, odo: s.open.odo, time: s.open.time, trailerKg: s.open.trailerKg } : null;
  local.charge = s.charge ? { soc: s.charge.soc, odo: s.charge.odo, time: s.charge.time } : null;
  if (s.lastOdo != null) local.lastOdo = s.lastOdo;
  if (s.lastDriver && !local.driver) local.driver = s.lastDriver;
  saveLocal();
}

async function flush() {
  if (sending || !navigator.onLine) return;
  sending = true;
  let sentAny = false;
  try {
    const items = (await DB.all()).sort((a, b) => a.seq - b.seq);
    for (const ev of items) {
      try {
        const j = await api({ action: 'submit', event: ev }, 120000);
        await DB.del(ev.id); sentAny = true;
        if (j.check) addLog(label(ev.type) + ' sent, but check: ' + j.check, 'warn');
        else addLog(label(ev.type) + ' sent' + (ev.odo != null ? ' (' + ev.odo + ' km)' : ''), 'ok');
      } catch (e) {
        if (e.server) { addLog(label(ev.type) + ' rejected: ' + e.message, 'bad'); ev.error = e.message; await DB.put(ev); }
        break; // keep order; retry later
      }
    }
  } finally {
    sending = false;
    if (sentAny) { try { await loadConfig(); } catch (e) {} }
    render();
  }
}

window.addEventListener('online', flush);
setInterval(flush, 60000);

// ------------------------------------------------------------ helpers

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(16).slice(2));
const fmtTime = iso => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const isBev = () => config && config.vehicle.powertrain === 'BEV';
function label(t) { return { service: 'Service measurements', start: 'Start drive', change: 'Condition change', end: 'End drive', fuel: 'Fuel', charge_start: 'Charge start', charge_end: 'Charge end', note: 'Note', accident: 'Accident report', damage: 'Damage report' }[t] || t; }

function getPosition() {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      p => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      () => res(null), { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}

// Shrinks a camera photo to <=1600px JPEG (about 300 KB) so it sends quickly on weak signal.
function shrink(file) {
  return new Promise((res, rej) => {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1600, s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      const dataUrl = c.toDataURL('image/jpeg', 0.82);
      res({ data: dataUrl.split(',')[1], mime: 'image/jpeg', preview: dataUrl });
    };
    img.onerror = rej; img.src = url;
  });
}

// ------------------------------------------------------------ home

async function render() {
  const app = $('#app');
  if (!LS.get('api', '') || !LS.get('code', '')) {
    app.innerHTML = `<section class="sheet"><h2>Set up this phone</h2><p>Open the setup link for this vehicle that the office sent you. It sets which car this phone logs for.</p></section>`;
    return;
  }
  if (!config) { app.innerHTML = `<section class="sheet"><p><span class="spin"></span> Loading project…</p></section>`; return; }
  const q = await DB.all();
  const o = local.open, c = local.charge;
  const bev = isBev();
  app.innerHTML = `
    <header><img class="logo" src="logo.svg" alt="VVTA"><div class="proj">${esc(config.project)}</div><div class="veh">${esc(config.vehicle.name)} <span class="dim">${esc(config.vehicle.role)}</span></div></header>
    ${q.length ? `<div class="banner">${q.length} entr${q.length > 1 ? 'ies' : 'y'} waiting to send${navigator.onLine ? ' <span class="spin"></span>' : ' (no signal, will send automatically)'}</div>` : ''}
    <div class="status">
      <div class="row"><span class="dim">Odometer</span><b>${local.lastOdo != null ? esc(local.lastOdo) + ' km' : '—'}</b></div>
      ${o ? `<div class="row"><span>Driving: <b>${esc(o.condition)}</b> · ${esc(o.load)}</span><span class="dim">${esc(o.driver)}</span></div>
             <div class="dim">since ${fmtTime(o.time)}${Object.keys(o.tags || {}).length ? ' · ' + esc(Object.values(o.tags).join(', ')) : ''}</div>`
          : `<div class="dim">No drive in progress</div>`}
      ${c ? `<div class="warn">Charging since ${fmtTime(c.time)} at ${esc(c.soc)}%</div>` : ''}
    </div>
    <div class="grid">
      ${o ? `<button class="big stop" data-go="end">End drive<small>odometer photo</small></button>
             <button class="big alt" data-go="change">Change condition<small>road type or ballast</small></button>`
          : `<button class="big go wide" data-go="start">Start drive<small>odometer photo</small></button>`}
      ${bev ? (c ? `<button class="big chg" data-go="charge_end">Stop charging<small>cluster photo (SOC %)</small></button>`
                 : `<button class="big chg" data-go="charge_start" ${o ? '' : ''}>Start charging<small>cluster photo (SOC %)</small></button>`)
            : `<button class="big fuel" data-go="fuel">Fuel<small>receipt + odometer</small></button>`}
      <button class="big alt" data-go="note">Note / issue<small>no photo needed</small></button>
      ${config.service ? `<button class="big alt wide" data-go="service" style="${serviceWarn() ? 'background:var(--fuel)' : ''}">Service measurements<small>${esc(serviceLine())}</small></button>` : ''}
      <button class="big stop wide" id="emerg">Accident / damage<small>emergency checklist · report a scrape or damage</small></button>
      ${(config.progress || []).length ? `<button class="big alt wide" id="left">Dashboard<small>${pctDone()}% done · ${leftSummary()}</small></button>` : ''}
    </div>
    <div class="log">${log.slice(0, 12).map(l => `<div class="${l.cls}">${fmtTime(l.t)} · ${esc(l.text)}</div>`).join('')}</div>
    <div class="log dim"><a href="#" id="refresh" style="color:var(--dim)">Refresh project settings</a></div>`;
  app.querySelectorAll('[data-go]').forEach(b => b.onclick = () => openFlow(b.dataset.go));
  if ($('#left')) $('#left').onclick = () => showLeft();
  $('#emerg').onclick = showEmergency;
  $('#refresh').onclick = async e => { e.preventDefault(); try { await loadConfig(); addLog('Settings refreshed', 'ok'); } catch (x) { addLog('Could not refresh: ' + x.message, 'bad'); } render(); };
}

// ------------------------------------------------------------ accident checklist and damage report
// From QPS, NSW Government, RACQ and MAIC guidance (checked Dec 2026).

function telLink(num, text) { return `<a class="tel" href="tel:${esc(String(num).replace(/[^0-9+]/g, ''))}">${esc(text || num)}</a>`; }

function showEmergency() {
  const boss = config.emergencyContact || {};
  const steps = [
    ['Stop and make it safe', 'Stop, hazard lights on, ignition off. Check yourself and your passengers. If anyone is hurt, help them but do not move them unless they are in danger.'],
    ['Call 000 if', 'anyone is injured or trapped, there is fire, fuel or oil on the road, a driver seems drunk or on drugs, or the road is blocked and dangerous.'],
    ['Photos before moving anything', 'Car positions, point of impact, damage on every vehicle, number plates, road, signs and skid marks. Then, if safe and the cars are blocking traffic, move them to the side.'],
    ['Exchange details (the law requires it)', 'Give your name and address, the car\'s rego, and the owner\'s name and address (below). Get the same from the other driver, plus phone, licence number, make, model and colour, and their insurer.'],
    ['Witnesses', 'Name, phone and email of anyone who saw it.'],
    ['Do not admit fault', 'Stick to the facts. Do not sign anything except a tow authority for a tow you arranged.'],
    ['Police', 'QLD: Policelink 131 444, or report online if only property is damaged. NSW: Police Assistance Line 131 444. Report within 24 hours if police did not come and a car was towed, property was damaged, an animal was hurt, or the other driver would not give details. Write down the police report or QP number.'],
    ['Tow trucks', 'You do not have to use a tow truck that turns up uninvited. Ring the office before any tow.'],
    ['Ring the office', 'Before driving on, tell the project manager what happened and whether the car is safe to drive.']
  ];
  $('#app').innerHTML = `<section class="sheet">
    <h2>Accident / damage</h2>
    <div class="grid" style="margin-bottom:8px">
      ${telLink('000', '📞 000 Emergency')}
      ${telLink('131444', '📞 131 444 Police (non-urgent)')}
      ${boss.phone ? telLink(boss.phone, '📞 ' + (boss.name || 'Office') + ' ' + boss.phone) : ''}
    </div>
    <div class="grid">
      <button class="big stop wide" data-go="accident">Accident report<small>another vehicle, person or property involved</small></button>
      <button class="big fuel wide" data-go="damage">Damage report<small>kerb or gutter scrape, stone chip, car park ding, animal, underbody hit</small></button>
    </div>
    <h3 class="sec">At an accident</h3>
    ${steps.map(([h, t], i) => `<div class="read"><b>${i + 1}. ${esc(h)}</b><div style="margin-top:4px;line-height:1.35">${esc(t)}</div></div>`).join('')}
    ${config.ownerDetails ? `<div class="read rule" style="margin-top:12px"><b>Owner details to give the other driver</b><div>${esc(config.ownerDetails)}</div><div>Rego: ${esc(config.vehicle.rego || config.vehicle.name)}</div></div>` : ''}
    <div class="actions"><button class="secondary" id="back">Back</button></div>
  </section>`;
  $('#app').querySelectorAll('[data-go]').forEach(b => b.onclick = () => openFlow(b.dataset.go));
  $('#back').onclick = render;
}

const DAMAGE_WHAT = ['Kerb / gutter scrape', 'Stone chip / windscreen', 'Car park ding', 'Underbody hit (rock, rut, debris)', 'Animal strike', 'Tyre / wheel damage', 'Vandalism / theft', 'Other'];
const DAMAGE_WHERE = ['Front bumper', 'Rear bumper', 'Front left wheel', 'Front right wheel', 'Rear left wheel', 'Rear right wheel', 'Left side', 'Right side', 'Windscreen / glass', 'Underbody', 'Roof', 'Mirror', 'Other'];

function incidentForm(kind) {
  const t = (k, label, ph, type) => `<label>${label}</label><input data-inc="${k}" type="${type || 'text'}" ${type === 'tel' ? 'inputmode="tel"' : ''} placeholder="${esc(ph || '')}">`;
  const yn = (k, label) => `<label>${label}</label><select data-inc="${k}"><option value="">Choose…</option><option>Yes</option><option>No</option></select>`;
  const multi = (k, opts) => `<div class="chips" data-incm="${k}">${opts.map(o => `<button class="chip" data-v="${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
  if (kind === 'damage') return `
    <label>What happened</label><select data-inc="what"><option value="">Choose…</option>${DAMAGE_WHAT.map(o => `<option>${esc(o)}</option>`).join('')}</select>
    <label>Where on the car (tap all that apply)</label>${multi('where', DAMAGE_WHERE)}
    ${yn('driveable', 'Is the car safe to keep driving?')}
    ${yn('warning', 'Any warning lights, noises or vibration since?')}
    <p class="dim">Animal strike in NSW: if the animal was injured, it must be reported to police within 24 hours.</p>
    <label>Describe it: where you were, speed, what you hit</label><textarea data-inc="description" rows="3"></textarea>`;
  return `
    ${yn('injuries', 'Anyone injured?')}
    ${yn('police', 'Did police come?')}
    ${t('policeRef', 'Police report / QP / event number', 'if you have one')}
    ${t('officer', 'Officer name and station', '')}
    <h3 class="sec">Other driver</h3>
    ${t('otherName', 'Name', '')}${t('otherPhone', 'Phone', '', 'tel')}${t('otherAddress', 'Address', '')}
    ${t('otherLicence', 'Licence number and state', '')}${t('otherRego', 'Rego', '')}
    ${t('otherVehicle', 'Make, model, colour', '')}${t('otherOwner', 'Owner, if not the driver', '')}${t('otherInsurer', 'Insurer', '')}
    <h3 class="sec">Witnesses</h3>
    <label>Names, phones, emails</label><textarea data-inc="witnesses" rows="2"></textarea>
    <h3 class="sec">What happened</h3>
    ${yn('driveable', 'Is our car safe to keep driving?')}
    ${yn('towed', 'Was any vehicle towed?')}
    <label>Where on our car is the damage (tap all that apply)</label>${multi('where', DAMAGE_WHERE)}
    <label>Describe it: road, direction, speed, who hit whom, weather</label><textarea data-inc="description" rows="4"></textarea>`;
}

function collectIncident() {
  const out = {};
  document.querySelectorAll('[data-inc]').forEach(el => { const v = el.value.trim(); if (v) out[el.dataset.inc] = v; });
  document.querySelectorAll('[data-incm]').forEach(g => { const v = [...g.querySelectorAll('.chip.on')].map(b => b.dataset.v); if (v.length) out[g.dataset.incm] = v.join(', '); });
  return out;
}

// ------------------------------------------------------------ what's left

function serviceLine() {
  const sv = config.service; if (!sv) return '';
  const odo = local.lastOdo || 0, to = sv.dueAt - odo;
  return to <= 0 ? `Due now (was due at ${sv.dueAt.toLocaleString()} km)` : `Next due at ${sv.dueAt.toLocaleString()} km, in ${to.toLocaleString()} km`;
}
function serviceWarn() { const sv = config.service; return sv && (sv.dueAt - (local.lastOdo || 0)) <= sv.warnKm; }

function leftSummary() {
  const p = config.progress || [];
  const rem = p.reduce((a, x) => a + x.remaining, 0), tgt = p.reduce((a, x) => a + x.target, 0);
  return `${rem.toLocaleString()} km to go of ${tgt.toLocaleString()}`;
}

function pctDone() {
  const p = config.progress || [];
  const tgt = p.reduce((a, x) => a + x.target, 0), done = p.reduce((a, x) => a + Math.min(x.done, x.target), 0);
  return tgt ? Math.round(done / tgt * 100) : 0;
}

// Opens straight away with the figures the phone already has, then refreshes them in the background.
async function showLeft(fresh) {
  if (!fresh && navigator.onLine) {
    loadConfig().then(() => { if ($('#dash')) showLeft(true); }, () => { const u = $('#dashupd'); if (u) u.textContent = 'Could not update (no signal?). Showing the last figures.'; });
  }
  const p = (config.progress || []).slice().sort((a, b) => b.remaining - a.remaining);
  const days = config.deadline ? Math.ceil((new Date(config.deadline) - new Date()) / 86400000) : null;
  const rem = p.reduce((a, x) => a + x.remaining, 0);
  const fs = config.fuelSummary;
  $('#app').innerHTML = `<section class="sheet">
    <h2 id="dash">Dashboard</h2>
    <div class="read"><div class="row"><b>All targets</b><b>${pctDone()}%</b></div>
      <div style="height:14px;background:var(--line);border-radius:7px;margin-top:8px;overflow:hidden"><div style="height:100%;width:${pctDone()}%;background:var(--fuel)"></div></div>
      <div class="dim" style="margin-top:4px">${leftSummary()}${days != null && days > 0 ? ` · ${days} days to deadline · about ${Math.round(rem / days)} km/day` : ''}</div></div>
    ${fs ? `<div class="read" style="margin-top:10px"><div class="row"><b>Fuel economy</b><span>${esc(fs.fills)} fills</span></div>
      <div class="row"><span class="dim">Last fill</span><span>${esc(fs.lastL100)} L/100km${fs.lastKmL ? ` · ${esc(fs.lastKmL)} km/L` : ''}${fs.lastTrip ? ` <span class="dim">(car showed ${esc(fs.lastTrip)} L/100km)</span>` : ''}</span></div>
      <div class="row"><span class="dim">Average</span><span>${esc(fs.avgL100)} L/100km${fs.avgKmL ? ` · ${esc(fs.avgKmL)} km/L` : ''}</span></div></div>` : ''}
    <p class="dim" id="dashupd">Updated ${config.synced ? fmtTime(config.synced) : 'when the phone last synced'}${!fresh && navigator.onLine ? ' · <span class="spin"></span> getting the latest…' : '.'}</p>
    ${p.map(x => {
      const pct = x.target ? Math.min(100, Math.round(x.done / x.target * 100)) : 0;
      return `<div class="read" style="margin-top:10px">
        <div class="row"><b>${esc([x.condition, x.load, x.tag].filter(Boolean).join(' · '))}</b><span class="${x.remaining ? '' : 'ok'}">${pct}%${x.remaining ? ' · ' + x.remaining + ' km left' : ' · Done'}</span></div>
        <div style="height:10px;background:var(--line);border-radius:5px;margin-top:8px;overflow:hidden"><div style="height:100%;width:${pct}%;background:${x.remaining ? 'var(--fuel)' : 'var(--go)'}"></div></div>
        <div class="dim" style="margin-top:4px">${x.done} of ${x.target} km</div></div>`;
    }).join('')}
    <div class="actions"><button class="secondary" id="back">Back</button></div></section>`;
  $('#back').onclick = () => render();
}

// ------------------------------------------------------------ service form

const WHEELS = [['FL', 'Front left'], ['FR', 'Front right'], ['RL', 'Rear left'], ['RR', 'Rear right']];

function serviceForm() {
  const cell = name => `<input class="mm" data-sv="${name}" type="number" inputmode="decimal" step="0.1" placeholder="mm">`;
  return `
    <h3 class="sec">Brake pads (mm)</h3>
    <p class="dim">8 pads: inner and outer on each wheel, measured at lead, centre and trail.</p>
    ${WHEELS.map(([w, name]) => `<div class="read"><b>${name}</b>
      <table class="mmgrid"><tr><th></th><th>Lead</th><th>Centre</th><th>Trail</th></tr>
      ${['inner', 'outer'].map(sd => `<tr><td>${sd === 'inner' ? 'Inner' : 'Outer'}</td>${[0, 1, 2].map(i => `<td>${cell(`pad.${w}.${sd}.${i}`)}</td>`).join('')}</tr>`).join('')}
      </table></div>`).join('')}
    <h3 class="sec">Oil</h3>
    <label>Fluid</label><select data-svf="fluid"><option>Engine oil</option><option>Reduction gear oil</option><option>Transmission oil</option><option>Other</option></select>
    <label>Exact quantity drained (litres)</label><input data-svf="oilQty" type="number" inputmode="decimal" step="0.01" placeholder="e.g. 5.35">
    <label>ALS sample bottle / label number</label><input data-svf="sampleId" type="text" placeholder="as written on the ALS bottle">
    <label class="chk"><input data-svf="sentToAls" type="checkbox"> Sample sent to ALS Brisbane</label>
    <h3 class="sec">Tyres – tread depth (mm)</h3>
    <div class="read"><table class="mmgrid"><tr><th></th><th>Inner</th><th>Centre</th><th>Outer</th></tr>
      ${WHEELS.map(([w, name]) => `<tr><td>${w}</td>${[0, 1, 2].map(i => `<td>${cell(`tyre.${w}.${i}`)}</td>`).join('')}</tr>`).join('')}
    </table></div>
    <label>Tyre pressures (optional, e.g. FL 36 FR 36 RL 38 RR 38)</label><input data-svf="pressures" type="text">
    <h3 class="sec">Brake discs – thickness (mm)</h3>
    <div class="read"><table class="mmgrid"><tr><th></th><th>Thickness</th></tr>
      ${WHEELS.map(([w]) => `<tr><td>${w}</td><td>${cell(`disc.${w}`)}</td></tr>`).join('')}</table></div>
    <h3 class="sec">Air filter and wheel alignment</h3>
    <label>Air filter weight (grams, at 0, 10,000 and 20,000 km)</label><input data-svf="airFilterG" type="number" inputmode="decimal" step="0.1" placeholder="leave blank if not weighed">
    <label>Wheel alignment</label><select data-svf="alignment"><option value="">Not done this time</option><option>Checked, in spec</option><option>Checked and adjusted</option></select>
    <label>Alignment readings / notes (optional)</label><input data-svf="alignmentNotes" type="text" placeholder="e.g. toe, camber before and after">
    <p class="dim">Oil sample: at 10,000 km the engine oil is drained and sampled. Use the Oil section above.</p>
    <h3 class="sec">Photos</h3>`;
}

function collectService() {
  const out = { pads: {}, tyres: {}, blank: 0 };
  document.querySelectorAll('[data-sv]').forEach(el => {
    const parts = el.dataset.sv.split('.'); const v = el.value.trim() === '' ? null : Number(el.value);
    if (v == null) out.blank++;
    if (parts[0] === 'disc') { out.discs = out.discs || {}; out.discs[parts[1]] = v; }
    else if (parts[0] === 'pad') { const [, w, sd, i] = parts; out.pads[w] = out.pads[w] || { inner: [null, null, null], outer: [null, null, null] }; out.pads[w][sd][+i] = v; }
    else { const [, w, i] = parts; out.tyres[w] = out.tyres[w] || [null, null, null]; out.tyres[w][+i] = v; }
  });
  document.querySelectorAll('[data-svf]').forEach(el => { out[el.dataset.svf] = el.type === 'checkbox' ? el.checked : (el.value.trim() === '' ? null : (el.type === 'number' ? Number(el.value) : el.value.trim())); });
  if (out.oilQty == null) out.blank++;
  return out;
}

// ------------------------------------------------------------ flows

const FLOWS = {
  start:        { title: 'Start drive', pick: true, shots: [{ kind: 'odometer', label: 'Photo of the odometer' }], fields: ['odo'] },
  change:       { title: 'Change condition', pick: true, parked: true, shots: [{ kind: 'odometer', label: 'Photo of the odometer now' }], fields: ['odo'] },
  end:          { title: 'End drive', split: true, shots: [{ kind: 'odometer', label: 'Photo of the odometer' }], fields: ['odo'], note: true },
  fuel:         { title: 'Fuel (filled to full)', rule: true,
                  shots: [{ kind: 'prefill', label: '1. BEFORE filling: photo of the cluster showing distance to empty and average fuel use', optional: true, ownRead: 'prefill' },
                          { kind: 'receipt', label: '2. AFTER filling: photo of the receipt (add more if it is long)', multi: true },
                          { kind: 'odometer', label: 'Photo of the odometer (skip if it is in another photo)', optional: true }],
                  fields: ['litres', 'price_per_litre', 'total_cost', 'station', 'doc_number', 'odo', 'dte', 'trip_avg', 'trip_unit'] },
  charge_start: { title: 'Start charging', shots: [{ kind: 'cluster', label: 'Photo of the cluster showing battery %' }], fields: ['soc', 'odo'] },
  charge_end:   { title: 'Stop charging', shots: [{ kind: 'cluster', label: 'Photo of the cluster showing battery %' }, { kind: 'charger', label: 'Photo of the charger screen (optional, for kWh)', optional: true }], fields: ['soc', 'kwh', 'total_cost', 'chargerType'] },
  service:      { title: 'Service measurements', service: true, readKinds: ['odometer'],
                  shots: [{ kind: 'odometer', label: 'Photo of the odometer' },
                          { kind: 'pads', label: 'Photos of the brake pads (one per wheel, add as many as needed)', multi: true, optional: true },
                          { kind: 'tyres', label: 'Photos of the tyres (one per tyre, add as many as needed)', multi: true, optional: true },
                          { kind: 'oil', label: 'Photo of the oil sample label (optional)', optional: true },
                          { kind: 'other', label: 'Photos of discs, air filter on the scale, alignment printout (optional)', multi: true, optional: true }],
                  fields: ['odo'], note: true },
  accident:     { title: 'Accident report', incident: 'accident', readKinds: ['odometer'],
                  shots: [{ kind: 'scene', label: 'Photos: car positions, impact point, damage on every vehicle, plates, road and signs', multi: true, optional: true },
                          { kind: 'other_party', label: 'Photos of the other driver\'s licence and rego (ask first)', multi: true, optional: true },
                          { kind: 'odometer', label: 'Photo of the odometer (optional)', optional: true }],
                  fields: ['odo'] },
  damage:       { title: 'Damage report', incident: 'damage', readKinds: ['odometer'],
                  shots: [{ kind: 'damage', label: 'Photos of the damage (close up and from a step back)', multi: true },
                          { kind: 'odometer', label: 'Photo of the odometer (optional)', optional: true }],
                  fields: ['odo'] },
  note:         { title: 'Note or issue', shots: [{ kind: 'issue', label: 'Photo (optional)', optional: true }], fields: [], note: true }
};

const FIELD = {
  odo: { label: 'Odometer km', type: 'number', read: 'odometer_km' },
  soc: { label: 'Battery %', type: 'number', read: 'soc_percent' },
  litres: { label: 'Litres', type: 'number', read: 'litres', step: '0.01' },
  price_per_litre: { label: '$ per litre', type: 'number', read: 'price_per_litre', step: '0.001' },
  total_cost: { label: 'Total $', type: 'number', read: 'total_cost', step: '0.01' },
  station: { label: 'Station', type: 'text', read: 'station' },
  doc_number: { label: 'Receipt / doc no.', type: 'text', read: 'doc_number' },
  kwh: { label: 'kWh from charger (optional)', type: 'number', read: 'kwh', step: '0.1' },
  chargerType: { label: 'Charger', type: 'select', options: ['', 'AC home/wall', 'AC public', 'DC fast'] },
  dte: { label: 'Distance to empty before filling (km)', type: 'number', read: 'range_km', from: 'prefill' },
  trip_avg: { label: 'Car\'s average fuel use before filling', type: 'number', read: 'avg_consumption', step: '0.1', from: 'prefill' },
  trip_unit: { label: 'Unit shown', type: 'select', options: ['km/L', 'L/100km'], read: 'avg_consumption_unit', from: 'prefill' }
};

function openFlow(type) {
  const f = FLOWS[type];
  const cur = local.open || {};
  const st = { type, photos: [], read: null, tags: Object.assign({}, cur.tags || {}), condition: type === 'change' ? '' : (cur.condition || ''), load: cur.load || '', driver: local.driver || '' };
  const app = $('#app');
  const chips = (name, opts, val) => `<div class="chips" data-chips="${esc(name)}">${opts.map(o => `<button class="chip ${o === val ? 'on' : ''}" data-v="${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
  app.innerHTML = `<section class="sheet">
    <h2>${esc(f.title)}</h2>
    ${f.parked ? `<div class="read rule"><b>Pull over first</b><div>Don't use the phone while driving. If you'd rather not stop, carry on and use "End with a split" when you finish the drive.</div></div>` : ''}
    ${f.rule && config.refuelRule ? `<div class="read rule"><b>Refuel rule</b><div>${esc(config.refuelRule)}</div></div>` : ''}
    ${f.pick || type === 'note' || f.service || f.incident ? `<label>${f.service ? 'Done by' : 'Driver'}</label><select id="driver"><option value="">Choose driver…</option>${config.drivers.map(d => `<option ${d === st.driver ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>` : ''}
    ${f.pick ? `<label>Driving condition</label>${chips('condition', config.conditions.map(c => c.name), st.condition)}
                <label>Load / ballast</label>${chips('load', config.loads, st.load)}
                <div id="trailerbox" style="display:${/tow/i.test(st.load) ? 'block' : 'none'}"><label>Trailer weight (kg)</label><input id="trailerKg" type="number" inputmode="numeric" value="${esc(cur.trailerKg != null && cur.trailerKg !== '' ? cur.trailerKg : ((config.loadKg || {})[st.load] || ''))}"></div>
                ${config.tags.map(t => `<label>${esc(t.group)}${t.required ? '' : ' (optional)'}</label>${chips('tag:' + t.group, t.options, st.tags[t.group])}`).join('')}` : ''}
    ${type === 'end' && local.open && (config.conditions.find(c => c.name === local.open.condition) || {}).instances ? `<label>Instances passed (e.g. construction zones)</label><input id="instances" type="number" inputmode="numeric">` : ''}
    ${f.split && local.open ? `<label class="chk"><input id="splitchk" type="checkbox"> End with a split: the road type or load changed during this drive</label>
      <div id="splitbox" style="display:none">
        <p class="dim">Started as <b>${esc(local.open.condition)} · ${esc(local.open.load)}</b>. Tell us about the last part, e.g. the drive home.</p>
        <label>Km driven in the last part</label><input id="splitKm" type="number" inputmode="numeric" placeholder="e.g. 45">
        <label>Last part: driving condition</label>${chips('splitcondition', config.conditions.map(c => c.name), '')}
        <label>Last part: load</label>${chips('splitload', config.loads, local.open.load)}
        <div id="splitTrailerBox" style="display:${/tow/i.test(local.open.load) ? 'block' : 'none'}"><label>Last part: trailer weight (kg)</label><input id="splitTrailerKg" type="number" inputmode="numeric" value="${esc(local.open.trailerKg || (config.loadKg || {})[local.open.load] || '')}"></div>
      </div>` : ''}
    ${f.service ? serviceForm() : ''}
    ${f.incident ? incidentForm(f.incident) : ''}
    ${f.shots.map((s, i) => `<label>${esc(s.label)}</label><button class="shot" data-shot="${i}">📷 Take photo</button><div class="thumbs" id="th${i}"></div>`).join('')}
    <div id="readpre"></div><div id="readbox"></div>
    <div id="fields">${f.fields.map(k => fieldHtml(k)).join('')}</div>
    ${f.note ? `<label>${type === 'end' ? 'Notes: route, issues noticed (optional)' : f.service ? 'Service notes (optional)' : 'What happened?'}</label><textarea id="note" rows="3"></textarea>` : ''}
    <div id="msg"></div>
    <div class="actions"><button class="secondary" id="cancel">Cancel</button><button class="primary" id="save">Save</button></div>
  </section>`;

  if (f.split && local.open) st.splitload = local.open.load;
  if ($('#splitchk')) $('#splitchk').onchange = () => { $('#splitbox').style.display = $('#splitchk').checked ? 'block' : 'none'; };
  app.querySelectorAll('[data-incm]').forEach(g => g.onclick = e => { const b = e.target.closest('.chip'); if (b) { e.preventDefault(); b.classList.toggle('on'); } });
  app.querySelectorAll('[data-chips]').forEach(g => g.onclick = e => {
    const b = e.target.closest('.chip'); if (!b) return;
    const name = g.dataset.chips; const v = b.dataset.v;
    const on = !b.classList.contains('on');
    g.querySelectorAll('.chip').forEach(x => x.classList.remove('on')); if (on) b.classList.add('on');
    if (name.startsWith('tag:')) { if (on) st.tags[name.slice(4)] = v; else delete st.tags[name.slice(4)]; }
    else st[name] = on ? v : '';
    if (name === 'splitload' && $('#splitTrailerBox')) $('#splitTrailerBox').style.display = /tow/i.test(st.splitload) ? 'block' : 'none';
    if (name === 'load' && $('#trailerbox')) {
      const tow = /tow/i.test(st.load); $('#trailerbox').style.display = tow ? 'block' : 'none';
      if (tow && !$('#trailerKg').value) $('#trailerKg').value = (config.loadKg || {})[st.load] || '';
    }
  });

  // One hidden file input; capture=environment opens the rear camera directly on Pixel.
  const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/*'; input.capture = 'environment';
  let shotIdx = 0;
  app.querySelectorAll('[data-shot]').forEach(b => b.onclick = () => { shotIdx = +b.dataset.shot; input.value = ''; input.click(); });
  input.onchange = async () => {
    const file = input.files[0]; if (!file) return;
    const s = f.shots[shotIdx];
    const p = await shrink(file); p.kind = s.kind;
    if (!s.multi) st.photos = st.photos.filter(x => x.kind !== s.kind);
    st.photos.push(p); st.lastKind = s.kind;
    $('#th' + shotIdx).innerHTML = st.photos.filter(x => x.kind === s.kind).map(x => `<img src="${x.preview}">`).join('');
    app.querySelector(`[data-shot="${shotIdx}"]`).textContent = s.multi ? '📷 Add another photo' : '📷 Retake photo';
    readNow(st, f);
  };

  if (f.service) {
    // Keeps typed measurements if the app is closed mid-service. Photos are not kept.
    const draft = LS.get('svdraft', {});
    document.querySelectorAll('[data-sv],[data-svf],#note').forEach(el => {
      const k = el.dataset.sv || el.dataset.svf || 'note';
      if (draft[k] != null) { if (el.type === 'checkbox') el.checked = draft[k]; else el.value = draft[k]; }
      el.addEventListener('input', () => { const d = LS.get('svdraft', {}); d[k] = el.type === 'checkbox' ? el.checked : el.value; LS.set('svdraft', d); });
      el.addEventListener('change', () => { const d = LS.get('svdraft', {}); d[k] = el.type === 'checkbox' ? el.checked : el.value; LS.set('svdraft', d); });
    });
    if (Object.keys(draft).length) $('#msg').innerHTML = '<p class="dim">Measurements from your unfinished service were restored. Retake any photos.</p>';
  }
  $('#cancel').onclick = () => render();
  $('#save').onclick = () => save(st, f);
}

function fieldHtml(k) {
  const d = FIELD[k];
  if (d.type === 'select') return `<label>${esc(d.label)}</label><select data-f="${k}">${d.options.map(o => `<option>${esc(o)}</option>`).join('')}</select>`;
  return `<label>${esc(d.label)}</label><input data-f="${k}" type="${d.type}" ${d.type === 'number' ? `inputmode="decimal" step="${d.step || '1'}"` : ''} placeholder="${navigator.onLine ? 'Read from photo' : 'Type it, or leave blank to read later'}">`;
}

async function readNow(st, f) {
  const own = f.shots.find(s => s.kind === st.lastKind && s.ownRead);
  if (own) return readOwn(st, f, own);
  const needed = f.shots.filter(s => !s.optional).every(s => st.photos.some(p => p.kind === s.kind));
  if (!needed || !f.fields.length) return;
  if (f.readKinds && st.lastKind && !f.readKinds.includes(st.lastKind)) return;
  const box = $('#readbox');
  if (!navigator.onLine) { box.innerHTML = `<div class="read warn">No signal. Type the figures below if you can, or leave them blank and the office copy will read the photo when it sends.</div>`; return; }
  box.innerHTML = `<div class="read"><span class="spin"></span> Reading photo…</div>`;
  try {
    const kind = st.type === 'fuel' ? 'fuel' : (st.type.startsWith('charge') ? 'cluster_soc' : 'odometer');
    const ownKinds = f.shots.filter(s => s.ownRead).map(s => s.kind);
    const ph = st.photos.filter(p => (!f.readKinds || f.readKinds.includes(p.kind)) && !ownKinds.includes(p.kind));
    const j = await api({ action: 'read', kind, photos: ph.map(p => ({ kind: p.kind, data: p.data, mime: p.mime })) }, 45000);
    const r = j.read; st.read = r;
    f.fields.forEach(k => {
      const d = FIELD[k]; const el = document.querySelector(`[data-f="${k}"]`);
      if (d.from) return;
      if (d.read && r[d.read] != null && el && !el.dataset.touched && !(k === 'odo' && el.value)) el.value = r[d.read];
    });
    const main = f.fields[0] && FIELD[f.fields[0]].read ? r[FIELD[f.fields[0]].read] : null;
    box.innerHTML = `<div class="read">
      <div class="dim">Read from photo – check it matches</div>
      <div class="val">${main != null ? esc(main) + (f.fields[0] === 'odo' ? ' km' : f.fields[0] === 'soc' ? ' %' : f.fields[0] === 'litres' ? ' L' : '') : '<span class="warn">Not found</span>'}</div>
      ${r.confidence !== 'high' ? `<div class="warn">Not sure: ${esc(r.notes || 'please check')}</div>` : ''}
      <div class="dim">Fix any figure below if it is wrong.</div></div>`;
  } catch (e) {
    box.innerHTML = `<div class="read warn">Couldn't read the photo (${esc(e.message)}). Type the figures below, or leave blank to read later.</div>`;
  }
  document.querySelectorAll('[data-f]').forEach(el => el.oninput = () => el.dataset.touched = '1');
}

/** Reads one photo on its own (the pre-fill cluster shot) and fills only the fields that come from it. */
async function readOwn(st, f, shot) {
  const box = $('#readpre');
  if (!navigator.onLine) { box.innerHTML = `<div class="read warn">No signal. Type the distance to empty and average below if you can; the office copy will read the photo later.</div>`; return; }
  box.innerHTML = `<div class="read"><span class="spin"></span> Reading the before-fill photo…</div>`;
  try {
    const ph = st.photos.filter(p => p.kind === shot.kind);
    const j = await api({ action: 'read', kind: shot.ownRead, photos: ph.map(p => ({ kind: p.kind, data: p.data, mime: p.mime })) }, 45000);
    const r = j.read; st.preRead = r;
    f.fields.forEach(k => {
      const d = FIELD[k]; const el = document.querySelector(`[data-f="${k}"]`);
      if (!el || el.dataset.touched) return;
      if (d.from === shot.ownRead && r[d.read] != null) el.value = /km\/?l/i.test(String(r[d.read])) ? 'km/L' : (k === 'trip_unit' ? 'L/100km' : r[d.read]);
      if (k === 'odo' && r.odometer_km != null && !el.value) el.value = r.odometer_km;
    });
    box.innerHTML = `<div class="read">
      <div class="dim">Before filling – check it matches</div>
      <div class="val">${r.range_km != null ? esc(r.range_km) + ' km to empty' : '<span class="warn">Distance to empty not found</span>'}</div>
      <div>${r.avg_consumption != null ? 'Average ' + esc(r.avg_consumption) + ' ' + esc(r.avg_consumption_unit || '') : '<span class="warn">Average not found</span>'}</div>
      ${r.range_km != null && r.range_km > 150 ? `<div class="warn">That is more than about 100 km to empty. Check the refuel rule before filling.</div>` : ''}
      ${r.confidence !== 'high' ? `<div class="warn">Not sure: ${esc(r.notes || 'please check')}</div>` : ''}</div>`;
  } catch (e) {
    box.innerHTML = `<div class="read warn">Couldn't read the photo (${esc(e.message)}). Type the figures below if you can.</div>`;
  }
  document.querySelectorAll('[data-f]').forEach(el => el.oninput = () => el.dataset.touched = '1');
}

async function save(st, f) {
  const msg = $('#msg'); const say = (t, c) => msg.innerHTML = `<p class="${c || 'bad'}">${esc(t)}</p>`;
  const drv = $('#driver'); if (drv) st.driver = drv.value;
  if ((f.pick || st.type === 'note' || f.service || f.incident) && !st.driver) return say(f.service ? 'Choose who did the service.' : 'Choose the driver.');
  let service = null;
  if (f.service) {
    service = collectService();
    if (service.blank && !st.confirmedBlank) { st.confirmedBlank = true; return say(`${service.blank} measurements are blank. Fill them in, or tap Save again to save without them.`, 'warn'); }
  }
  const incident = f.incident ? collectIncident() : null;
  if (f.incident === 'damage' && !incident.what) return say('Choose what happened.');
  if (f.incident && !incident.description && !st.confirmedNoDesc) { st.confirmedNoDesc = true; return say('Add a short description if you can, or tap Save again to send without one.', 'warn'); }
  if (f.pick && !st.condition) return say('Choose the driving condition.');
  if (f.pick && !st.load) return say('Choose the load.');
  const trailerKg = f.pick && /tow/i.test(st.load) ? (Number($('#trailerKg').value) || null) : (!f.pick && local.open ? local.open.trailerKg || null : null);
  if (f.pick && /tow/i.test(st.load) && !trailerKg) return say('Type the trailer weight in kg.');
  if (f.pick) { const miss = config.tags.filter(t => t.required && !st.tags[t.group]); if (miss.length) return say('Choose ' + miss.map(t => t.group).join(', ') + '.'); }
  const wantSplit = !!($('#splitchk') && $('#splitchk').checked);
  const splitKm = wantSplit ? Number($('#splitKm').value) : 0;
  if (wantSplit && !(splitKm > 0)) return say('Type the km driven in the last part.');
  if (wantSplit && !st.splitcondition) return say('Choose the driving condition for the last part.');
  if (wantSplit && !st.splitload) return say('Choose the load for the last part.');
  const splitTrailer = wantSplit && /tow/i.test(st.splitload) ? (Number($('#splitTrailerKg').value) || null) : null;
  if (wantSplit && /tow/i.test(st.splitload) && !splitTrailer) return say('Type the trailer weight for the last part.');
  const missingShot = f.shots.find(s => !s.optional && !st.photos.some(p => p.kind === s.kind));
  if (missingShot) return say('Take the photo first: ' + missingShot.label.toLowerCase() + '.');

  const vals = {};
  f.fields.forEach(k => { const el = document.querySelector(`[data-f="${k}"]`); const v = el ? el.value.trim() : ''; if (v !== '') vals[k] = FIELD[k].type === 'number' ? Number(v) : v; });

  if (vals.odo != null && local.lastOdo != null && !st.confirmedOdo) {
    const d = vals.odo - local.lastOdo;
    if (d < 0 || d > (config.maxJumpKm || 1500)) {
      st.confirmedOdo = true;
      return say(d < 0 ? `That is lower than the last reading (${local.lastOdo} km). Check it, then tap Save again if it is right.` : `That is ${d} km since the last reading. Check it, then tap Save again if it is right.`, 'warn');
    }
  }

  $('#save').disabled = true; msg.innerHTML = `<p class="dim"><span class="spin"></span> Getting location…</p>`;
  const pos = await getPosition();
  const ev = {
    id: uuid(), seq: Date.now(), type: st.type, time: new Date().toISOString(),
    driver: st.driver || (local.open && local.open.driver) || local.driver || '',
    condition: f.pick ? st.condition : (local.open && local.open.condition) || '',
    load: f.pick ? st.load : (local.open && local.open.load) || '',
    tags: f.pick ? st.tags : (local.open && local.open.tags) || {},
    trailerKg: trailerKg,
    odo: vals.odo != null ? vals.odo : null, odoSource: vals.odo != null ? (st.read && st.read.odometer_km === vals.odo ? 'photo, confirmed' : 'typed') : '',
    soc: vals.soc != null ? vals.soc : null, litres: vals.litres != null ? vals.litres : null,
    price_per_litre: vals.price_per_litre != null ? vals.price_per_litre : null, total_cost: vals.total_cost != null ? vals.total_cost : null,
    station: vals.station || null, doc_number: vals.doc_number || null,
    dte: vals.dte != null ? vals.dte : null, trip_avg: vals.trip_avg != null ? vals.trip_avg : null, trip_unit: vals.trip_avg != null ? (vals.trip_unit || '') : '', kwh: vals.kwh != null ? vals.kwh : null, chargerType: vals.chargerType || '',
    instances: $('#instances') ? Number($('#instances').value) || '' : '',
    note: $('#note') ? $('#note').value.trim() : '',
    lat: pos ? pos.lat : null, lng: pos ? pos.lng : null, acc: pos ? pos.acc : null,
    read: st.read || null,
    service: service,
    incident: incident,
    photos: st.photos.map(p => ({ kind: p.kind, data: p.data, mime: p.mime }))
  };
  if (wantSplit) {
    const o = local.open || {};
    if (ev.odo == null) { $('#save').disabled = false; return say('Type the end odometer below so the split can be worked out.'); }
    const at = ev.odo - splitKm;
    if (o.odo != null && at <= o.odo) { $('#save').disabled = false; return say(`That is more than the whole drive (${ev.odo - o.odo} km). Check the km of the last part.`); }
    const t0 = o.time ? new Date(o.time).getTime() : null, t1 = new Date(ev.time).getTime();
    const tAt = t0 && o.odo != null ? new Date(t0 + (t1 - t0) * (at - o.odo) / (ev.odo - o.odo)) : new Date(t1 - 60000);
    const chg = {
      id: uuid(), seq: ev.seq, type: 'change', time: tAt.toISOString(), driver: ev.driver, condition: st.splitcondition, load: st.splitload,
      tags: ev.tags, trailerKg: splitTrailer, odo: at, odoSource: 'split entered at end of drive (' + splitKm + ' km last part)',
      note: 'Split entered at end of drive; time estimated from km', lat: null, lng: null, photos: []
    };
    ev.seq = ev.seq + 1;
    ev.condition = st.splitcondition; ev.load = st.splitload; ev.trailerKg = splitTrailer;
    await DB.put(chg);
  }
  await DB.put(ev);
  if (st.type === 'service') LS.set('svdraft', {});

  // Update the phone's own view straight away, so drivers can carry on offline.
  if (ev.driver && st.type !== 'service') local.driver = ev.driver;
  if (ev.odo != null) local.lastOdo = Math.max(local.lastOdo || 0, ev.odo);
  if (st.type === 'start' || st.type === 'change') local.open = { condition: ev.condition, load: ev.load, tags: ev.tags, driver: ev.driver, odo: ev.odo, time: ev.time, trailerKg: ev.trailerKg };
  if (st.type === 'end') local.open = null;
  if (st.type === 'charge_start') local.charge = { soc: ev.soc, odo: ev.odo, time: ev.time };
  if (st.type === 'charge_end') local.charge = null;
  saveLocal();
  addLog(label(st.type) + ' saved' + (ev.odo != null ? ' (' + ev.odo + ' km)' : ''), '');
  render();
  flush();
}

// ------------------------------------------------------------ boot

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
render();
if (LS.get('api', '')) loadConfig().then(render, e => { $('#app').innerHTML = `<section class="sheet"><h2>Can't reach the office sheet</h2><p class="bad">${esc(e.message)}</p><p>Check signal and reopen the app.</p></section>`; }).then(flush);
