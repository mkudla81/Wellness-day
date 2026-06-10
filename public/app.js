/* Wellness Day SPA */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let providers = [];
let wellnessDays = [];
let credentials = [];

// Hosted booking platforms recognized by the scraper (for credential scoping).
const PLATFORMS = [
  'calendly', 'acuity', 'square', 'mindbody', 'vagaro', 'booksy', 'fresha',
  'styleseat', 'zocdoc', 'janeapp', 'simplepractice', 'setmore', 'schedulicity',
  'glossgenius', 'massagebook', 'mangomint', 'boulevard', 'tebra', 'solv'
];

// ---------- helpers ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('Authentication required.');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function esc(s) {
  const div = document.createElement('div');
  div.textContent = s ?? '';
  return div.innerHTML;
}

function money(n) {
  return n == null ? '—' : `$${Number(n).toFixed(Number.isInteger(n) ? 0 : 2)}`;
}

function setStatus(el, msg, kind = '') {
  el.textContent = msg;
  el.className = `status ${kind}`;
}

const STATUS_BADGE = {
  planned: ['Planned', 'warn'],
  confirmed: ['Booked ✓', 'ok'],
  action_required: ['One click left', 'warn'],
  failed: ['Failed', 'fail'],
  booked: ['Booked ✓', 'ok'],
  partially_booked: ['Partially booked', 'warn']
};
function badge(status) {
  const [label, cls] = STATUS_BADGE[status] || [status, ''];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

// ---------- navigation ----------
$$('.nav-btn').forEach((btn) =>
  btn.addEventListener('click', () => {
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $$('.view').forEach((v) => v.classList.add('hidden'));
    $(`#view-${btn.dataset.view}`).classList.remove('hidden');
    if (btn.dataset.view === 'plan') renderPlan();
    if (btn.dataset.view === 'days') renderDays();
  })
);

// ---------- providers ----------
$('#add-provider-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const statusEl = $('#add-provider-status');
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  setStatus(statusEl, 'Scanning the site for booking paths, services, and staff…');
  try {
    const p = await api('/api/providers', { method: 'POST', body: { url: $('#provider-url').value } });
    providers.push(p);
    $('#provider-url').value = '';
    setStatus(statusEl, `Saved ${p.name}: found ${p.bookingPaths.length} booking path(s), ${p.services.length} service(s), ${p.staff.length} staff.`, 'ok');
    renderProviders();
  } catch (err) {
    setStatus(statusEl, err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function providerCard(p) {
  const prefs = p.preferences || { favoriteServiceIds: [], preferredStaffId: null, notes: '' };
  const services = p.services
    .map(
      (s) => `<tr>
        <td><span class="fav" title="Toggle favorite" data-fav="${s.id}">${prefs.favoriteServiceIds.includes(s.id) ? '★' : '☆'}</span></td>
        <td>${esc(s.name)}</td>
        <td>${money(s.price)}</td>
        <td>${s.duration ? s.duration + ' min' : '—'}</td>
      </tr>`
    )
    .join('');
  const staffOptions = ['<option value="">No preference</option>']
    .concat(p.staff.map((s) => `<option value="${s.id}" ${prefs.preferredStaffId === s.id ? 'selected' : ''}>${esc(s.name)}${s.role ? ` (${esc(s.role)})` : ''}</option>`))
    .join('');
  const paths = p.bookingPaths
    .map((b) => `<li><a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.label)}</a> ${b.platform ? `<span class="badge platform">${esc(b.platform)}</span>` : ''}</li>`)
    .join('');
  const notes = (p.scrapeNotes || []).map((n) => `<p class="scrape-note">⚠ ${esc(n)}</p>`).join('');

  return `<div class="card provider-card" data-id="${p.id}">
    <div class="head">
      <h3>${esc(p.name)} <span class="badge">${esc(p.category)}</span></h3>
      <a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(new URL(p.url).hostname)}</a>
    </div>
    ${notes}
    <details open>
      <summary>Services (${p.services.length})</summary>
      ${p.services.length ? `<table class="service-table"><tr><th></th><th>Service</th><th>Price</th><th>Duration</th></tr>${services}</table>` : '<p class="muted">None detected yet.</p>'}
      <div class="inline-add">
        <input placeholder="Add service, e.g. Deep tissue massage" data-add="service-name" />
        <input class="small" type="number" min="0" step="0.01" placeholder="$" data-add="service-price" />
        <input class="small" type="number" min="0" placeholder="min" data-add="service-duration" />
        <button data-action="add-service">Add</button>
      </div>
    </details>
    <details>
      <summary>Booking paths (${p.bookingPaths.length})</summary>
      ${p.bookingPaths.length ? `<ul class="booking-paths">${paths}</ul>` : '<p class="muted">None detected.</p>'}
      <div class="inline-add">
        <input placeholder="https://… booking link" data-add="path-url" />
        <button data-action="add-path">Add</button>
      </div>
    </details>
    <details>
      <summary>Staff &amp; preferences</summary>
      <label class="field"><span>Preferred staff member</span>
        <select data-pref="staff">${staffOptions}</select>
      </label>
      <div class="inline-add">
        <input placeholder="Add staff name" data-add="staff-name" />
        <input placeholder="Role (optional)" data-add="staff-role" />
        <button data-action="add-staff">Add</button>
      </div>
      <label class="field"><span>Notes (allergies, room temperature, “light pressure”…)</span>
        <textarea data-pref="notes" rows="2">${esc(prefs.notes)}</textarea>
      </label>
      <button data-action="save-prefs" class="primary">Save preferences</button>
    </details>
    <div class="card-actions">
      <button data-action="rescrape">↻ Re-scan site</button>
      <button data-action="delete" class="danger">Remove</button>
    </div>
  </div>`;
}

function renderProviders() {
  const list = $('#provider-list');
  list.innerHTML = providers.length
    ? providers.map(providerCard).join('')
    : '<p class="empty">No providers yet — paste a website above to get started.</p>';
  renderCredentialScopeOptions();
}

$('#provider-list').addEventListener('click', async (e) => {
  const card = e.target.closest('.provider-card');
  if (!card) return;
  const id = card.dataset.id;
  const p = providers.find((x) => x.id === id);
  const action = e.target.dataset.action;

  // Toggle favorite star
  if (e.target.dataset.fav) {
    const sid = e.target.dataset.fav;
    const favs = new Set(p.preferences.favoriteServiceIds);
    favs.has(sid) ? favs.delete(sid) : favs.add(sid);
    p.preferences.favoriteServiceIds = [...favs];
    await api(`/api/providers/${id}/preferences`, { method: 'PUT', body: p.preferences });
    renderProviders();
    return;
  }
  if (!action) return;

  try {
    if (action === 'delete') {
      if (!confirm(`Remove ${p.name}?`)) return;
      await api(`/api/providers/${id}`, { method: 'DELETE' });
      providers = providers.filter((x) => x.id !== id);
    } else if (action === 'rescrape') {
      e.target.disabled = true;
      e.target.textContent = 'Scanning…';
      const updated = await api(`/api/providers/${id}/rescrape`, { method: 'POST' });
      providers = providers.map((x) => (x.id === id ? updated : x));
    } else if (action === 'save-prefs') {
      const updated = await api(`/api/providers/${id}/preferences`, {
        method: 'PUT',
        body: {
          preferredStaffId: $('[data-pref="staff"]', card).value || null,
          favoriteServiceIds: p.preferences.favoriteServiceIds,
          notes: $('[data-pref="notes"]', card).value
        }
      });
      providers = providers.map((x) => (x.id === id ? updated : x));
    } else if (action === 'add-service') {
      const name = $('[data-add="service-name"]', card).value.trim();
      if (!name) return;
      const price = parseFloat($('[data-add="service-price"]', card).value) || null;
      const duration = parseInt($('[data-add="service-duration"]', card).value, 10) || null;
      const updated = await api(`/api/providers/${id}`, {
        method: 'PUT',
        body: { services: [...p.services, { name, price, duration }] }
      });
      providers = providers.map((x) => (x.id === id ? updated : x));
    } else if (action === 'add-staff') {
      const name = $('[data-add="staff-name"]', card).value.trim();
      if (!name) return;
      const role = $('[data-add="staff-role"]', card).value.trim();
      const updated = await api(`/api/providers/${id}`, {
        method: 'PUT',
        body: { staff: [...p.staff, { name, role }] }
      });
      providers = providers.map((x) => (x.id === id ? updated : x));
    } else if (action === 'add-path') {
      const url = $('[data-add="path-url"]', card).value.trim();
      if (!url) return;
      const updated = await api(`/api/providers/${id}`, {
        method: 'PUT',
        body: { bookingPaths: [...p.bookingPaths, { url, label: 'Manually added', platform: null }] }
      });
      providers = providers.map((x) => (x.id === id ? updated : x));
    }
    renderProviders();
  } catch (err) {
    alert(err.message);
    renderProviders();
  }
});

// ---------- plan a day ----------
function renderPlan() {
  const container = $('#plan-providers');
  if (!providers.length) {
    container.innerHTML = '<p class="empty">Add some providers first.</p>';
    return;
  }
  if (!$('#plan-date').value) {
    const d = new Date(Date.now() + 86400000 * 2);
    $('#plan-date').value = d.toISOString().slice(0, 10);
  }
  container.innerHTML = providers
    .map((p) => {
      if (!p.services.length) return '';
      const prefs = p.preferences || { favoriteServiceIds: [] };
      const sorted = [...p.services].sort(
        (a, b) => prefs.favoriteServiceIds.includes(b.id) - prefs.favoriteServiceIds.includes(a.id)
      );
      const staffSel = p.staff.length
        ? `<select data-staff>${['<option value="">Any staff</option>']
            .concat(p.staff.map((s) => `<option value="${s.id}" ${prefs.preferredStaffId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`))
            .join('')}</select>`
        : '';
      const rows = sorted
        .map(
          (s) => `<div class="plan-service">
            <label><input type="checkbox" data-provider="${p.id}" data-service="${s.id}" />
              ${prefs.favoriteServiceIds.includes(s.id) ? '★ ' : ''}${esc(s.name)}
              <span class="price">${money(s.price)}${s.duration ? ` · ${s.duration} min` : ''}</span>
            </label>
            <input type="time" data-time value="" title="Preferred time" />
            ${staffSel}
          </div>`
        )
        .join('');
      return `<div class="plan-provider"><h3>${esc(p.name)} <span class="badge">${esc(p.category)}</span></h3>${rows}</div>`;
    })
    .join('') || '<p class="empty">Your providers have no services saved yet — add some on the Providers tab.</p>';
  updateTotal();
}

$('#plan-providers').addEventListener('change', updateTotal);

function selectedItems() {
  return $$('#plan-providers input[type="checkbox"]:checked').map((cb) => {
    const row = cb.closest('.plan-service');
    return {
      providerId: cb.dataset.provider,
      serviceId: cb.dataset.service,
      time: $('[data-time]', row)?.value || null,
      staffId: $('[data-staff]', row)?.value || null
    };
  });
}

function updateTotal() {
  const items = selectedItems();
  let total = 0;
  for (const item of items) {
    const p = providers.find((x) => x.id === item.providerId);
    const s = p?.services.find((x) => x.id === item.serviceId);
    total += s?.price || 0;
  }
  $('#plan-total').textContent = `Total: ${money(total)} · ${items.length} service${items.length === 1 ? '' : 's'}`;
}

$('#create-day-btn').addEventListener('click', async () => {
  const statusEl = $('#plan-status');
  const items = selectedItems();
  const date = $('#plan-date').value;
  if (!date) return setStatus(statusEl, 'Pick a date first.', 'error');
  if (!items.length) return setStatus(statusEl, 'Select at least one service.', 'error');
  $('#create-day-btn').disabled = true;
  try {
    const day = await api('/api/wellness-days', { method: 'POST', body: { date, items } });
    wellnessDays.push(day);
    setStatus(statusEl, 'Wellness day created! Booking now…', 'ok');
    const booked = await api(`/api/wellness-days/${day.id}/book`, { method: 'POST' });
    wellnessDays = wellnessDays.map((d) => (d.id === booked.id ? booked : d));
    setStatus(statusEl, '', '');
    $('[data-view="days"]').click();
  } catch (err) {
    setStatus(statusEl, err.message, 'error');
  } finally {
    $('#create-day-btn').disabled = false;
  }
});

// ---------- wellness days ----------
function dayCard(d) {
  const items = d.items
    .map(
      (i) => `<div class="day-item">
        <span class="when">${i.time ? esc(i.time) : 'Anytime'}</span>
        <span class="what"><strong>${esc(i.serviceName)}</strong> at ${esc(i.providerName)}
          ${i.staffName ? `with ${esc(i.staffName)}` : ''} · ${money(i.price)}</span>
        ${badge(i.status)}
        ${i.message ? `<span class="msg">${esc(i.message)} ${i.bookingUrl ? `<a href="${esc(i.bookingUrl)}" target="_blank" rel="noopener">Open booking page →</a>` : ''}</span>` : ''}
        ${i.screenshot ? `<a class="shot" href="${esc(i.screenshot)}" target="_blank" rel="noopener"><img src="${esc(i.screenshot)}" alt="Booking flow screenshot" loading="lazy" /></a>` : ''}
      </div>`
    )
    .join('');
  const dateStr = new Date(d.date + 'T12:00:00').toLocaleDateString(undefined, {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
  });
  return `<div class="card day-card" data-id="${d.id}">
    <div class="head"><h3>${dateStr} ${badge(d.status)}</h3><strong>${money(d.totalCost)}</strong></div>
    <div class="items">${items}</div>
    <div class="card-actions">
      ${d.status !== 'booked' ? '<button data-action="rebook" class="primary">Book / retry</button>' : ''}
      <button data-action="delete-day" class="danger">Delete</button>
    </div>
  </div>`;
}

function renderDays() {
  const list = $('#days-list');
  const sorted = [...wellnessDays].sort((a, b) => b.date.localeCompare(a.date));
  list.innerHTML = sorted.length
    ? sorted.map(dayCard).join('')
    : '<p class="empty">No wellness days yet — plan one from the “Plan a Day” tab.</p>';
}

$('#days-list').addEventListener('click', async (e) => {
  const card = e.target.closest('.day-card');
  if (!card) return;
  const id = card.dataset.id;
  const action = e.target.dataset.action;
  try {
    if (action === 'delete-day') {
      if (!confirm('Delete this wellness day?')) return;
      await api(`/api/wellness-days/${id}`, { method: 'DELETE' });
      wellnessDays = wellnessDays.filter((d) => d.id !== id);
    } else if (action === 'rebook') {
      e.target.disabled = true;
      e.target.textContent = 'Booking…';
      const booked = await api(`/api/wellness-days/${id}/book`, { method: 'POST' });
      wellnessDays = wellnessDays.map((d) => (d.id === id ? booked : d));
    }
    renderDays();
  } catch (err) {
    alert(err.message);
    renderDays();
  }
});

// ---------- credentials ----------
function credScopeLabel(c) {
  if (c.providerId) {
    const p = providers.find((x) => x.id === c.providerId);
    return p ? p.name : 'Deleted provider';
  }
  if (c.platform) return c.platform;
  return c.site || 'Unknown';
}

function renderCredScopeOptions() {
  const sel = $('#cred-scope');
  const providerOpts = providers
    .map((p) => `<option value="provider:${p.id}">${esc(p.name)}</option>`)
    .join('');
  const platformOpts = PLATFORMS.map((p) => `<option value="platform:${p}">${p}</option>`).join('');
  sel.innerHTML = `
    <optgroup label="My providers">${providerOpts || '<option disabled>None saved yet</option>'}</optgroup>
    <optgroup label="Booking platforms">${platformOpts}</optgroup>
    <optgroup label="Other"><option value="site">A specific site / portal…</option></optgroup>`;
}

$('#cred-scope').addEventListener('change', () => {
  $('#cred-site').classList.toggle('hidden', $('#cred-scope').value !== 'site');
});

function renderCredentials() {
  renderCredScopeOptions();
  const list = $('#credential-list');
  list.innerHTML = credentials.length
    ? credentials
        .map(
          (c) => `<div class="cred-item" data-id="${c.id}">
            <span class="scope">${esc(credScopeLabel(c))}</span>
            <span>${esc(c.username)}</span>
            <span class="dots">••••••••</span>
            <button data-action="change-password">Change password</button>
            <button data-action="delete-cred" class="danger">Remove</button>
            ${c.notes ? `<span class="notes">${esc(c.notes)}</span>` : ''}
          </div>`

$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const user = await api('/api/user', {
    method: 'PUT',
    body: {
      name: $('#profile-name').value,
      email: $('#profile-email').value,
      phone: $('#profile-phone').value
    }
  });
  setStatus($('#profile-status'), 'Saved.', 'ok');
});

// ---------- credentials ----------
function credScopeLabel(c) {
  if (c.providerId) {
    const p = providers.find((x) => x.id === c.providerId);
    return `Provider · ${p ? p.name : 'unknown'}`;
  }
  if (c.platform) return `Platform · ${c.platform}`;
  if (c.site) return `Site · ${c.site}`;
  return 'Login';
}

function renderCredentialScopeOptions() {
  const sel = $('#cred-scope');
  if (!sel) return;
  const opts = ['<optgroup label="A specific provider">'];
  for (const p of providers) opts.push(`<option value="provider:${p.id}">${esc(p.name)}</option>`);
  opts.push('</optgroup><optgroup label="A booking platform">');
  for (const pl of PLATFORMS) opts.push(`<option value="platform:${pl}">${pl}</option>`);
  opts.push('</optgroup><optgroup label="Other"><option value="site:">A website domain…</option></optgroup>');
  sel.innerHTML = opts.join('');
}

function renderCredentials() {
  const list = $('#credential-list');
  if (!list) return;
  list.innerHTML = credentials.length
    ? credentials
        .map(
          (c) => `<div class="cred-item" data-id="${c.id}">
            <span class="scope">${esc(credScopeLabel(c))}</span>
            <span>${esc(c.username)}</span>
            <span class="dots">${c.hasPassword ? '••••••••' : '(no password)'}</span>
            <button data-action="cred-edit">Update password</button>
            <button data-action="cred-delete" class="danger">Delete</button>
            ${c.notes ? `<span class="notes">${esc(c.notes)}</span>` : ''}
          </div>`
        )
        .join('')
    : '<p class="muted">No logins saved yet.</p>';
}

const credScope = () => $('#cred-scope');

function syncCredSiteVisibility() {
  const isSite = credScope().value.startsWith('site:');
  $('#cred-site').classList.toggle('hidden', !isSite);
}

$('#add-credential-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const statusEl = $('#credential-status');
  const [kind, val] = credScope().value.split(/:(.*)/s);
  const body = {
    username: $('#cred-username').value,
    password: $('#cred-password').value,
    notes: $('#cred-notes').value
  };
  if (kind === 'provider') body.providerId = val;
  else if (kind === 'platform') body.platform = val;
  else if (kind === 'site') body.site = $('#cred-site').value;
  try {
    const cred = await api('/api/credentials', { method: 'POST', body });
    credentials.push(cred);
    e.target.reset();
    syncCredSiteVisibility();
    setStatus(statusEl, 'Login saved and encrypted.', 'ok');
    renderCredentials();
  } catch (err) {
    setStatus(statusEl, err.message, 'error');
  }
});

$('#credential-list').addEventListener('click', async (e) => {
  const item = e.target.closest('.cred-item');
  if (!item) return;
  const id = item.dataset.id;
  const action = e.target.dataset.action;
  try {
    if (action === 'cred-delete') {
      if (!confirm('Delete this saved login?')) return;
      await api(`/api/credentials/${id}`, { method: 'DELETE' });
      credentials = credentials.filter((c) => c.id !== id);
    } else if (action === 'cred-edit') {
      const password = prompt('Enter the new password for this login:');
      if (!password) return;
      const updated = await api(`/api/credentials/${id}`, { method: 'PUT', body: { password } });
      credentials = credentials.map((c) => (c.id === id ? updated : c));
    } else {
      return;
    }
    renderCredentials();
  } catch (err) {
    setStatus($('#credential-status'), err.message, 'error');
  }
});

// ---------- auth ----------
const logoutBtn = $('#logout-btn');
logoutBtn.addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  location.replace('/login');
});

// ---------- init ----------
$('#cred-scope').addEventListener('change', syncCredSiteVisibility);

(async function init() {
  const [user, provs, days, creds] = await Promise.all([
    api('/api/user'),
    api('/api/providers'),
    api('/api/wellness-days'),
    api('/api/credentials')
  ]);
  providers = provs;
  wellnessDays = days;
  credentials = creds;
  $('#profile-name').value = user.name || '';
  $('#profile-email').value = user.email || '';
  $('#profile-phone').value = user.phone || '';
  renderProviders();
  renderCredentialScopeOptions();
  renderCredentials();

  // Show the sign-out button only when authentication is enabled.
  api('/api/auth')
    .then((s) => {
      if (s.authEnabled) $('#logout-btn').classList.remove('hidden');
    })
    .catch(() => {});

  // Report whether the headless-browser booking driver is active.
  api('/api/system/browser')
    .then(({ available }) => {
      const el = $('#browser-status');
      if (!el) return;
      el.textContent = available
        ? '🤖 Automated booking is active: for JavaScript-based booking platforms, the app drives a headless browser to pick your date/time and fill your details, stopping before any payment step.'
        : 'ℹ️ Headless browser not available here — interactive booking platforms will hand you a date-prefilled link to finish manually.';
    })
    .catch(() => {});
})();
