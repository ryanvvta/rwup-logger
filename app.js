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
  local.open = s.open ? { condition: s.open.condition, load: s.open.load, tags: s.open.tags || {}, driver: s.open.driver, odo: s.open.odo, time: s.open.time } : null;
  local.charge = s.charge ? { soc: s.charge.soc, odo: s.charge.odo, time: s.charge.time } : null;
  if (s.lastOdo != null) local.lastOdo = s.lastOdo;
  if (s.lastDriver && !local.driver) local.driver = s.lastDriver;
  saveLocal();
}

async function flush() {
  if (sending || !navigator.onLine) return;
  sending = true;
  try {
    const items = (await DB.all()).sort((a, b) => a.seq - b.seq);
    for (const ev of items) {
      try {
        const j = await api({ action: 'submit', event: ev }, 120000);
        await DB.del(ev.id);
        if (j.check) addLog(label(ev.type) + ' sent, but check: ' + j.check, 'warn');
        else addLog(label(ev.type) + ' sent' + (ev.odo != null ? ' (' + ev.odo + ' km)' : ''), 'ok');
      } catch (e) {
        if (e.server) { addLog(label(ev.type) + ' rejected: ' + e.message, 'bad'); ev.error = e.message; await DB.put(ev); }
        break; // keep order; retry later
      }
    }
  } finally { sending = false; render(); }
}

window.addEventListener('online', flush);
setInterval(flush, 60000);

// ------------------------------------------------------------ helpers

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(16).slice(2));
const fmtTime = iso => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const isBev = () => config && config.vehicle.powertrain === 'BEV';
function label(t) { return { start: 'Start drive', change: 'Condition change', end: 'End drive', fuel: 'Fuel', charge_start: 'Charge start', charge_end: 'Charge end', note: 'Note' }[t] || t; }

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
    <header><div class="proj">${esc(config.project)}</div><div class="veh">${esc(config.vehicle.name)} <span class="dim">${esc(config.vehicle.role)}</span></div></header>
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
    </div>
    <div class="log">${log.slice(0, 12).map(l => `<div class="${l.cls}">${fmtTime(l.t)} · ${esc(l.text)}</div>`).join('')}</div>
    <div class="log dim"><a href="#" id="refresh" style="color:var(--dim)">Refresh project settings</a></div>`;
  app.querySelectorAll('[data-go]').forEach(b => b.onclick = () => openFlow(b.dataset.go));
  $('#refresh').onclick = async e => { e.preventDefault(); try { await loadConfig(); addLog('Settings refreshed', 'ok'); } catch (x) { addLog('Could not refresh: ' + x.message, 'bad'); } render(); };
}

// ------------------------------------------------------------ flows

const FLOWS = {
  start:        { title: 'Start drive', pick: true, shots: [{ kind: 'odometer', label: 'Photo of the odometer' }], fields: ['odo'] },
  change:       { title: 'Change condition', pick: true, shots: [{ kind: 'odometer', label: 'Photo of the odometer now' }], fields: ['odo'] },
  end:          { title: 'End drive', shots: [{ kind: 'odometer', label: 'Photo of the odometer' }], fields: ['odo'], note: true },
  fuel:         { title: 'Fuel (filled to full)', shots: [{ kind: 'receipt', label: 'Photo of the receipt (add more if it is long)', multi: true }, { kind: 'odometer', label: 'Photo of the odometer (skip if it is in the receipt photo)', optional: true }], fields: ['litres', 'price_per_litre', 'total_cost', 'station', 'doc_number', 'odo'] },
  charge_start: { title: 'Start charging', shots: [{ kind: 'cluster', label: 'Photo of the cluster showing battery %' }], fields: ['soc', 'odo'] },
  charge_end:   { title: 'Stop charging', shots: [{ kind: 'cluster', label: 'Photo of the cluster showing battery %' }, { kind: 'charger', label: 'Photo of the charger screen (optional, for kWh)', optional: true }], fields: ['soc', 'kwh', 'total_cost', 'chargerType'] },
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
  chargerType: { label: 'Charger', type: 'select', options: ['', 'AC home/wall', 'AC public', 'DC fast'] }
};

function openFlow(type) {
  const f = FLOWS[type];
  const cur = local.open || {};
  const st = { type, photos: [], read: null, tags: Object.assign({}, cur.tags || {}), condition: type === 'change' ? '' : (cur.condition || ''), load: cur.load || '', driver: local.driver || '' };
  const app = $('#app');
  const chips = (name, opts, val) => `<div class="chips" data-chips="${esc(name)}">${opts.map(o => `<button class="chip ${o === val ? 'on' : ''}" data-v="${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
  app.innerHTML = `<section class="sheet">
    <h2>${esc(f.title)}</h2>
    ${f.pick || type === 'note' ? `<label>Driver</label><select id="driver"><option value="">Choose driver…</option>${config.drivers.map(d => `<option ${d === st.driver ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>` : ''}
    ${f.pick ? `<label>Driving condition</label>${chips('condition', config.conditions.map(c => c.name), st.condition)}
                <label>Load / ballast</label>${chips('load', config.loads, st.load)}
                ${config.tags.map(t => `<label>${esc(t.group)}${t.required ? '' : ' (optional)'}</label>${chips('tag:' + t.group, t.options, st.tags[t.group])}`).join('')}` : ''}
    ${type === 'end' && local.open && (config.conditions.find(c => c.name === local.open.condition) || {}).instances ? `<label>Instances passed (e.g. construction zones)</label><input id="instances" type="number" inputmode="numeric">` : ''}
    ${f.shots.map((s, i) => `<label>${esc(s.label)}</label><button class="shot" data-shot="${i}">📷 Take photo</button><div class="thumbs" id="th${i}"></div>`).join('')}
    <div id="readbox"></div>
    <div id="fields">${f.fields.map(k => fieldHtml(k)).join('')}</div>
    ${f.note ? `<label>${type === 'end' ? 'Notes: route, issues noticed (optional)' : 'What happened?'}</label><textarea id="note" rows="3"></textarea>` : ''}
    <div id="msg"></div>
    <div class="actions"><button class="secondary" id="cancel">Cancel</button><button class="primary" id="save">Save</button></div>
  </section>`;

  app.querySelectorAll('[data-chips]').forEach(g => g.onclick = e => {
    const b = e.target.closest('.chip'); if (!b) return;
    const name = g.dataset.chips; const v = b.dataset.v;
    const on = !b.classList.contains('on');
    g.querySelectorAll('.chip').forEach(x => x.classList.remove('on')); if (on) b.classList.add('on');
    if (name.startsWith('tag:')) { if (on) st.tags[name.slice(4)] = v; else delete st.tags[name.slice(4)]; }
    else st[name] = on ? v : '';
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
    st.photos.push(p);
    $('#th' + shotIdx).innerHTML = st.photos.filter(x => x.kind === s.kind).map(x => `<img src="${x.preview}">`).join('');
    app.querySelector(`[data-shot="${shotIdx}"]`).textContent = s.multi ? '📷 Add another photo' : '📷 Retake photo';
    readNow(st, f);
  };

  $('#cancel').onclick = () => render();
  $('#save').onclick = () => save(st, f);
}

function fieldHtml(k) {
  const d = FIELD[k];
  if (d.type === 'select') return `<label>${esc(d.label)}</label><select data-f="${k}">${d.options.map(o => `<option>${esc(o)}</option>`).join('')}</select>`;
  return `<label>${esc(d.label)}</label><input data-f="${k}" type="${d.type}" ${d.type === 'number' ? `inputmode="decimal" step="${d.step || '1'}"` : ''} placeholder="${navigator.onLine ? 'Read from photo' : 'Type it, or leave blank to read later'}">`;
}

async function readNow(st, f) {
  const needed = f.shots.filter(s => !s.optional).every(s => st.photos.some(p => p.kind === s.kind));
  if (!needed || !f.fields.length) return;
  const box = $('#readbox');
  if (!navigator.onLine) { box.innerHTML = `<div class="read warn">No signal. Type the figures below if you can, or leave them blank and the office copy will read the photo when it sends.</div>`; return; }
  box.innerHTML = `<div class="read"><span class="spin"></span> Reading photo…</div>`;
  try {
    const kind = st.type === 'fuel' ? 'fuel' : (st.type.startsWith('charge') ? 'cluster_soc' : 'odometer');
    const j = await api({ action: 'read', kind, photos: st.photos.map(p => ({ kind: p.kind, data: p.data, mime: p.mime })) }, 45000);
    const r = j.read; st.read = r;
    f.fields.forEach(k => {
      const d = FIELD[k]; const el = document.querySelector(`[data-f="${k}"]`);
      if (d.read && r[d.read] != null && el && !el.dataset.touched) el.value = r[d.read];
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

async function save(st, f) {
  const msg = $('#msg'); const say = (t, c) => msg.innerHTML = `<p class="${c || 'bad'}">${esc(t)}</p>`;
  const drv = $('#driver'); if (drv) st.driver = drv.value;
  if ((f.pick || st.type === 'note') && !st.driver) return say('Choose the driver.');
  if (f.pick && !st.condition) return say('Choose the driving condition.');
  if (f.pick && !st.load) return say('Choose the load.');
  if (f.pick) { const miss = config.tags.filter(t => t.required && !st.tags[t.group]); if (miss.length) return say('Choose ' + miss.map(t => t.group).join(', ') + '.'); }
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
    odo: vals.odo != null ? vals.odo : null, odoSource: vals.odo != null ? (st.read && st.read.odometer_km === vals.odo ? 'photo, confirmed' : 'typed') : '',
    soc: vals.soc != null ? vals.soc : null, litres: vals.litres != null ? vals.litres : null,
    price_per_litre: vals.price_per_litre != null ? vals.price_per_litre : null, total_cost: vals.total_cost != null ? vals.total_cost : null,
    station: vals.station || null, doc_number: vals.doc_number || null, kwh: vals.kwh != null ? vals.kwh : null, chargerType: vals.chargerType || '',
    instances: $('#instances') ? Number($('#instances').value) || '' : '',
    note: $('#note') ? $('#note').value.trim() : '',
    lat: pos ? pos.lat : null, lng: pos ? pos.lng : null, acc: pos ? pos.acc : null,
    read: st.read || null,
    photos: st.photos.map(p => ({ kind: p.kind, data: p.data, mime: p.mime }))
  };
  await DB.put(ev);

  // Update the phone's own view straight away, so drivers can carry on offline.
  if (ev.driver) local.driver = ev.driver;
  if (ev.odo != null) local.lastOdo = Math.max(local.lastOdo || 0, ev.odo);
  if (st.type === 'start' || st.type === 'change') local.open = { condition: ev.condition, load: ev.load, tags: ev.tags, driver: ev.driver, odo: ev.odo, time: ev.time };
  if (st.type === 'end') local.open = null;
  if (st.type === 'charge_start') local.charge = { soc: ev.soc, odo: ev.odo, time: ev.time };
  if (st.type === 'charge_end') local.charge = null;
  saveLocal();
  addLog(label(st.type) + ' saved' + (ev.odo != null ? ' (' + ev.odo + ' km)' : ''), '');
  render();
  flush();
}

// ------------------------------------------------------------ boot

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
if (LS.get('api', '')) loadConfig().then(render, e => { $('#app').innerHTML = `<section class="sheet"><h2>Can't reach the office sheet</h2><p class="bad">${esc(e.message)}</p><p>Check signal and reopen the app.</p></section>`; }).then(flush);
