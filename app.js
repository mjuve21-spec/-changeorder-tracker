// ==========================================
// 1. CONFIG
// ==========================================
const SUPABASE_URL = 'https://abnrqfvdufheqwxsgopi.supabase.co';
const SUPABASE_KEY = 'sb_publishable_XiP5kq8HRyrH4FQzMkL-7Q_AEEO5Y9c';
const SITE_URL = (window.location.origin && window.location.origin !== 'null') ? window.location.origin : window.location.href.replace(/[^/]*$/, '').replace(/\/$/, '');const { createClient } = supabase;
const db = createClient(SUPABASE_URL, SUPABASE_KEY);

// ==========================================
// 2. STATE
// ==========================================
let currentUser = null;
let currentProfile = null;
let profileLoadError = false;
let orders = [];
let selectedId = null;
let currentFilter = 'All';
let currentSearch = '';
let isSignUpMode = false;
let lastLoadedUserId = null;

// Monotonic counters to discard stale async responses across auth events.
let authGen = 0;
let ordersRequestSeq = 0;

// Guards against duplicate submissions.
let authInFlight = false;
let savingOrder = false;
const inFlight = new Set();       // order ids being updated/deleted
let sendingApprovalId = null;

// ==========================================
// 3. AUTH
// ==========================================
function setAuthMode(signUp) {
  isSignUpMode = !!signUp;
  const title = document.getElementById('auth-title');
  const submit = document.getElementById('auth-submit');
  const sw = document.getElementById('auth-switch-text');
  const err = document.getElementById('auth-error');
  if (title) title.innerText = isSignUpMode ? 'Create your workspace' : 'Sign in to your workspace';
  if (submit) submit.innerText = isSignUpMode ? 'Create Account' : 'Sign In';
  if (sw) sw.innerText = isSignUpMode ? 'Already have an account?' : 'New contractor? Create an account';
  if (err) err.classList.add('hidden');
}

function toggleAuthMode() {
  setAuthMode(!isSignUpMode);
}

async function handleAuth() {
  if (authInFlight) return;
  const emailEl = document.getElementById('auth-email');
  const pwEl = document.getElementById('auth-password');
  const errBox = document.getElementById('auth-error');
  const submitBtn = document.getElementById('auth-submit');
  if (!emailEl || !pwEl || !errBox) return;

  const email = emailEl.value.trim();
  const password = pwEl.value;

  errBox.classList.add('hidden');
  errBox.innerText = '';

  if (!email || password.length < 6) {
    errBox.innerText = 'Enter a valid email and password (6+ chars).';
    errBox.classList.remove('hidden');
    return;
  }

  const modeAtStart = isSignUpMode;
  authInFlight = true;
  if (submitBtn) submitBtn.disabled = true;

  try {
    if (modeAtStart) {
      const { data, error } = await db.auth.signUp({ email, password });
      if (error) {
        errBox.innerText = error.message;
        errBox.classList.remove('hidden');
        return;
      }
      if (!data.session) {
        setAuthMode(false);
        errBox.innerText = 'Account created. Check your email to confirm, then sign in.';
        errBox.classList.remove('hidden');
        return;
      }
    } else {
      const { error } = await db.auth.signInWithPassword({ email, password });
      if (error) {
        errBox.innerText = error.message;
        errBox.classList.remove('hidden');
      }
    }
  } finally {
    authInFlight = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function logout() {
  await db.auth.signOut();
}

function clearUserState() {
  currentUser = null;
  currentProfile = null;
  profileLoadError = false;
  orders = [];
  selectedId = null;
  currentFilter = 'All';
  currentSearch = '';
  lastLoadedUserId = null;
  ordersRequestSeq++;

  const list = document.getElementById('order-list');
  if (list) list.innerHTML = '';
  const detail = document.getElementById('detail-content');
  if (detail) detail.innerHTML = '';
  const exposure = document.getElementById('stat-exposure');
  if (exposure) exposure.innerText = '$0';
  const overdue = document.getElementById('stat-overdue');
  if (overdue) overdue.innerText = '$0';
  const oldest = document.getElementById('stat-oldest');
  if (oldest) oldest.innerText = '—';
  const paid = document.getElementById('stat-paid');
  if (paid) paid.innerText = '$0';
  const planName = document.getElementById('plan-name');
  if (planName) planName.innerText = '';
  const userEmail = document.getElementById('user-email');
  if (userEmail) userEmail.innerText = '';
  const upgradeBtn = document.getElementById('upgrade-btn');
  if (upgradeBtn) upgradeBtn.classList.add('hidden');
}

db.auth.onAuthStateChange((_event, session) => {
  const gen = ++authGen;
  setTimeout(() => { processAuthChange(session, gen); }, 0);
});

async function processAuthChange(session, myGen) {
  if (myGen !== authGen) return;
  if (!session) {
    clearUserState();
    const auth = document.getElementById('auth-screen');
    const app = document.getElementById('app-shell');
    if (auth) auth.classList.remove('hidden');
    if (app) app.classList.add('hidden');
    return;
  }

  const userId = session.user.id;
  if (lastLoadedUserId === userId && currentUser && currentUser.id === userId) {
    currentUser = session.user;
    return;
  }

  clearUserState();
  currentUser = session.user;
  const auth = document.getElementById('auth-screen');
  const app = document.getElementById('app-shell');
  if (auth) auth.classList.add('hidden');
  if (app) app.classList.remove('hidden');
  const userEmail = document.getElementById('user-email');
  if (userEmail) userEmail.innerText = session.user.email || '';

  try {
    await loadProfileForUser(userId, myGen);
    if (myGen !== authGen) return;
    const ordersResult = await fetchOrdersForUser(userId, myGen);
    if (myGen !== authGen) return;
    if (ordersResult && ordersResult.ok) {
      lastLoadedUserId = userId;
    }
  } catch (err) {
    console.error('initial load failed', err);
    if (myGen === authGen) {
      const list = document.getElementById('order-list');
      if (list) list.innerHTML = `<div class="empty-state">Failed to load your data: ${esc(err.message || 'unknown error')}</div>`;
    }
  }
}

// ==========================================
// 4. PROFILE & STRIPE
// ==========================================
async function loadProfileForUser(userId, myGen) {
  let data, error;
  try {
    const res = await db
      .from('profiles')
      .select('id, email, plan_status, stripe_customer_id, stripe_subscription_id, created_at')
      .eq('id', userId)
      .maybeSingle();
    data = res.data;
    error = res.error;
  } catch (err) {
    console.error('loadProfile exception', err);
    error = err;
  }

  if (myGen !== authGen) return;
  if (!currentUser || currentUser.id !== userId) return;

  if (error && error.code !== 'PGRST116') {
    console.error('loadProfile error', error);
    currentProfile = null;
    profileLoadError = true;
    updatePlanUI();
    return;
  }

  profileLoadError = false;
  currentProfile = !data ? { plan_status: 'free' } : data;
  updatePlanUI();
}

function updatePlanUI() {
  const planName = document.getElementById('plan-name');
  const upgradeBtn = document.getElementById('upgrade-btn');
  if (profileLoadError) {
    if (planName) planName.innerText = 'Plan unavailable';
    if (upgradeBtn) upgradeBtn.classList.remove('hidden');
    return;
  }
  if (!currentProfile) {
    if (planName) planName.innerText = '';
    if (upgradeBtn) upgradeBtn.classList.remove('hidden');
    return;
  }
  const isPro = currentProfile.plan_status === 'pro';
  if (planName) planName.innerText = isPro ? 'Pro ($49/mo)' : 'Free (max 3 orders)';
  if (upgradeBtn) upgradeBtn.classList.toggle('hidden', isPro);
}

async function startCheckout() {
  const btn = document.getElementById('upgrade-btn');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const { data: { session } } = await db.auth.getSession();
    if (!session) { alert('Please sign in again.'); return; }
    const { data, error } = await db.functions.invoke('stripe-checkout', {
      headers: { Authorization: `Bearer ${session.access_token}` },
      body: {},
    });
    if (data && data.url) {
      window.location.href = data.url;
      return;
    }
    if (data && data.error) {
      alert('Could not start checkout: ' + data.error);
      return;
    }
    if (error) {
      const msg = error.message || 'unknown error';
      if (/STRIPE_SECRET_KEY|STRIPE_PRICE_ID|not configured/i.test(msg)) {
        alert('Stripe is not configured yet. Add STRIPE_SECRET_KEY and STRIPE_PRICE_ID in Supabase Edge Function secrets.');
      } else {
        alert('Could not start checkout: ' + msg);
      }
      return;
    }
    alert('Stripe is not configured yet. Add STRIPE_SECRET_KEY and STRIPE_PRICE_ID in Supabase Edge Function secrets.');
  } catch (err) {
    alert('Could not start checkout: ' + (err && err.message ? err.message : 'unexpected error'));
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ==========================================
// 5. HELPERS — currency, CSV, escape, dates
// ==========================================
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function formatMoney(n, currency) {
  const num = Number(n) || 0;
  const cur = String(currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur, maximumFractionDigits: 0 }).format(num);
  } catch (e) {
    return cur + ' ' + num.toLocaleString();
  }
}

function formatMoneyExact(n, currency) {
  const num = Number(n) || 0;
  const cur = String(currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(num);
  } catch (e) {
    return cur + ' ' + num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
}

function sumByCurrency(list) {
  const totals = {};
  for (const o of list) {
    const cur = String(o.currency || 'USD').toUpperCase();
    totals[cur] = (totals[cur] || 0) + (Number(o.amount) || 0);
  }
  return totals;
}

function formatTotals(totals) {
  const entries = Object.entries(totals);
  if (entries.length === 0) return formatMoney(0, 'USD');
  if (entries.length === 1) return formatMoney(entries[0][1], entries[0][0]);
  entries.sort((a, b) => b[1] - a[1]);
  return entries.map(([cur, amt]) => formatMoney(amt, cur)).join(' + ');
}

function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function formatDateOnly(iso) {
  if (!iso) return '—';
  let d;
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) {
    const s = iso.length === 10 ? iso + 'T00:00:00Z' : iso;
    d = new Date(s);
  } else {
    d = new Date(iso);
  }
  if (isNaN(d)) return '—';
  return d.toLocaleDateString(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDateTimeLocal(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function isoToDateInput(iso) {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso.slice(0, 10);
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const pad = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

function localToday() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
}

function dateInputToIso(value) {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (m) return m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00.000Z';
  const d = new Date(value);
  if (isNaN(d)) return null;
  return d.toISOString();
}

function coReference(id) {
  if (!id) return 'CO';
  const cleaned = String(id).replace(/-/g, '').toUpperCase();
  return 'CO-' + cleaned;
}

// ==========================================
// 6. DATA
// ==========================================
async function fetchOrdersForUser(userId, myGen) {
  const mySeq = ++ordersRequestSeq;
  let data, error;
  try {
    const res = await db
      .from('change_orders')
      .select('id, user_id, project, description, amount, status, due_date, direction, client_name, client_email, approval_token, approved_at, approved_by, paid_at, currency, created_at, updated_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    data = res.data;
    error = res.error;
  } catch (err) {
    console.error('fetchOrders exception', err);
    error = err;
  }

  if (mySeq !== ordersRequestSeq) return { ok: false, error: 'stale' };
  if (myGen !== authGen) return { ok: false, error: 'stale' };
  if (!currentUser || currentUser.id !== userId) return { ok: false, error: 'stale' };

  if (error) {
    const list = document.getElementById('order-list');
    if (list) list.innerHTML = `<div class="empty-state">Could not load orders: ${esc(error.message || 'unknown error')}</div>`;
    return { ok: false, error: error.message || 'unknown error' };
  }

  orders = data || [];
  updateStats();
  renderList();
  if (selectedId && orders.some(o => o.id === selectedId)) {
    renderDetail(selectedId);
  } else if (orders.length > 0) {
    selectOrder(orders[0].id);
  } else {
    selectedId = null;
    const detail = document.getElementById('detail-content');
    if (detail) detail.innerHTML = '<div class="empty-state">No orders yet. Click “+ Log Order”.</div>';
  }
  return { ok: true };
}

async function refreshOrders() {
  if (!currentUser) return { ok: false };
  const gen = authGen;
  return fetchOrdersForUser(currentUser.id, gen);
}

function isClosed(o) { return o.status === 'Paid' || o.status === 'Rejected'; }
function calcExposure(o) {
  if (isClosed(o)) return 0;
  return Number(o.amount) || 0;
}
function isOverdue(o) {
  if (isClosed(o)) return false;
  const ref = o.due_date || o.created_at;
  if (!ref) return false;
  const t = new Date(ref).getTime();
  if (isNaN(t)) return false;
  return (Date.now() - t) > 48 * 3600000;
}

function updateStats() {
  const active = orders.filter(o => !isClosed(o));
  const overdue = active.filter(isOverdue);
  const paid = orders.filter(o => o.status === 'Paid');
  const expEl = document.getElementById('stat-exposure');
  if (expEl) expEl.innerText = formatTotals(sumByCurrency(active));
  const overEl = document.getElementById('stat-overdue');
  if (overEl) overEl.innerText = formatTotals(sumByCurrency(overdue));
  const paidEl = document.getElementById('stat-paid');
  if (paidEl) paidEl.innerText = formatTotals(sumByCurrency(paid));
  const oldEl = document.getElementById('stat-oldest');
  if (oldEl) {
    const withDates = active.filter(o => o.created_at && !isNaN(new Date(o.created_at).getTime()));
    if (withDates.length === 0) {
      oldEl.innerText = '—';
    } else {
      const oldest = withDates.reduce((a, b) => new Date(a.created_at) < new Date(b.created_at) ? a : b);
      const days = Math.max(0, Math.floor((Date.now() - new Date(oldest.created_at).getTime()) / 86400000));
      oldEl.innerText = days + 'd';
    }
  }
}

function filterList(status, el) {
  if (status === 'All Projects') status = 'All';
  currentFilter = status || 'All';
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  if (el && el.classList) el.classList.add('active');
  const sel = document.getElementById('project-filter');
  if (sel && ['All','Active','Pending','Overdue','Approved'].indexOf(currentFilter) !== -1) {
    sel.value = currentFilter;
  }
  renderList();
}

function renderList() {
  const list = document.getElementById('order-list');
  if (!list) return;
  let filtered = orders.slice();
  if (currentFilter === 'Pending')  filtered = filtered.filter(o => ['Active', 'Pending'].indexOf(o.status) !== -1);
  if (currentFilter === 'Active')   filtered = filtered.filter(o => o.status === 'Active');
  if (currentFilter === 'Overdue')  filtered = filtered.filter(isOverdue);
  if (currentFilter === 'Approved') filtered = filtered.filter(o => o.status === 'Approved');
  if (currentSearch) {
    const q = currentSearch.toLowerCase();
    filtered = filtered.filter(o => (
      (o.project || '').toLowerCase().indexOf(q) !== -1 ||
      (o.description || '').toLowerCase().indexOf(q) !== -1 ||
      (o.client_name || '').toLowerCase().indexOf(q) !== -1 ||
      (o.client_email || '').toLowerCase().indexOf(q) !== -1
    ));
  }
  filtered.sort((a, b) => calcExposure(b) - calcExposure(a));

  if (filtered.length === 0) {
    list.innerHTML = '<div class="empty-state">No change orders in this view.</div>';
    return;
  }

  list.innerHTML = filtered.map(o => {
    const over = isOverdue(o);
    const dateStr = o.due_date ? formatDateOnly(o.due_date) : formatDateTimeLocal(o.created_at);
    const dir = o.direction === 'sub' ? 'SUB' : 'OWNER';
    const statusClass = esc(String(o.status || '').toLowerCase());
    return (
      '<div class="list-item' + (over ? ' high-exposure' : '') + (selectedId === o.id ? ' selected' : '') + '" ' +
      'data-id="' + esc(o.id) + '" onclick="selectOrder(this.dataset.id)">' +
      '<div class="li-left">' +
      '<h4>' + esc(o.project) + '</h4>' +
      '<p>' + esc(coReference(o.id)) + ' · ' + dir + '</p>' +
      '</div>' +
      '<div class="li-mid">' +
      '<div class="amt">' + formatMoney(o.amount, o.currency) + '</div>' +
      '<div class="reason">' + esc(o.description) + '</div>' +
      '</div>' +
      '<div class="li-right">' +
      '<span class="pill ' + (over ? 'overdue' : statusClass) + '">' + (over ? 'Overdue' : esc(o.status)) + '</span>' +
      (over ? '<span class="pill high">High Exposure</span>' : '') +
      '<span class="li-date">📅 ' + dateStr + '</span>' +
      '</div>' +
      '</div>'
    );
  }).join('');
}

function selectOrder(id) {
  selectedId = id;
  renderList();
  renderDetail(id);
}

function renderDetail(id) {
  const o = orders.find(x => x.id === id);
  if (!o) return;
  const detail = document.getElementById('detail-content');
  if (!detail) return;

  const exp = calcExposure(o);
  const over = isOverdue(o);
  const dueStr = o.due_date ? formatDateOnly(o.due_date) : '—';
  const approvalLink = SITE_URL + '/approve.html?t=' + encodeURIComponent(o.approval_token || '');
  const dirLabel = o.direction === 'sub' ? 'Subcontractor' : 'Owner';
  const html = [];

  html.push('<div class="detail-row"><label>Change Order #</label><div class="recessed-box">' + esc(coReference(o.id)) + '</div></div>');
  html.push('<div class="detail-row"><label>Direction</label><div class="recessed-box">' + dirLabel + '</div></div>');
  html.push('<div class="detail-row"><label>Project</label><div class="recessed-box">' + esc(o.project) + '</div></div>');
  if (o.client_name) html.push('<div class="detail-row"><label>Client</label><div class="recessed-box">' + esc(o.client_name) + '</div></div>');
  if (o.client_email) html.push('<div class="detail-row"><label>Client Email</label><div class="recessed-box">' + esc(o.client_email) + '</div></div>');
  html.push('<div class="detail-row"><label>Amount</label><div class="recessed-box">' + formatMoneyExact(o.amount, o.currency) + '</div></div>');
  html.push('<div class="detail-row"><label>Reason</label><div class="recessed-box">' + esc(o.description) + '</div></div>');
  html.push('<div class="detail-row"><label>Status</label><div class="recessed-box' + (over ? ' danger' : '') + '">' + (over ? '⚠️ Overdue' : '✅ ' + esc(o.status)) + '</div></div>');
  if (o.approved_at) html.push('<div class="detail-row"><label>Approved</label><div class="recessed-box">' + esc(o.approved_by || '—') + ' · ' + new Date(o.approved_at).toLocaleString() + '</div></div>');
  if (o.paid_at) html.push('<div class="detail-row"><label>Paid</label><div class="recessed-box">' + new Date(o.paid_at).toLocaleString() + '</div></div>');
  html.push('<div class="detail-row"><label>Due Date</label><div class="recessed-box">' + dueStr + '</div></div>');
  html.push('<div class="detail-row"><label>Exposure</label><div class="exposure-big">' + formatMoney(exp, o.currency) + '</div></div>');

  if (o.approval_token && o.status !== 'Approved' && o.status !== 'Paid' && o.status !== 'Rejected') {
    html.push(
      '<div class="detail-row">' +
      '<label>Client approval link</label>' +
      '<div class="recessed-box" style="word-break:break-all;font-size:11px">' +
      '<a href="' + esc(approvalLink) + '" target="_blank" rel="noopener">' + esc(approvalLink) + '</a>' +
      '</div>' +
      '<div style="display:flex;gap:6px;margin-top:6px;">' +
      '<button class="btn btn-ghost" style="flex:1" data-id="' + esc(o.id) + '" onclick="copyApprovalLink(this.dataset.id)">Copy link</button>' +
      '<button class="btn btn-ghost" style="flex:1" data-id="' + esc(o.id) + '" onclick="sendApprovalLink(this.dataset.id)">Send to client</button>' +
      '</div>' +
      '</div>'
    );
  }

  if (o.status !== 'Approved' && o.status !== 'Paid' && o.status !== 'Rejected') {
    html.push('<button class="btn-approve" data-id="' + esc(o.id) + '" onclick="updateStatus(this.dataset.id, \'Approved\')">✓ Mark Approved</button>');
  } else {
    html.push('<button class="btn-approve" style="filter:grayscale(0.3);opacity:0.8;" disabled>' + esc(o.status) + '</button>');
  }
  if (o.status !== 'Paid' && o.status !== 'Rejected') {
    html.push('<button class="btn-approve" style="background:#1e8449;margin-top:6px" data-id="' + esc(o.id) + '" onclick="updateStatus(this.dataset.id, \'Paid\')">💵 Mark Paid</button>');
  }

  html.push(
    '<div style="display:flex; gap:8px; margin-top:8px;">' +
    '<button class="btn btn-ghost" style="flex:1" data-id="' + esc(o.id) + '" onclick="generateDisputePacket(this.dataset.id)">📄 Change Order Summary</button>' +
    '<button class="btn btn-ghost" data-id="' + esc(o.id) + '" onclick="openEditModal(this.dataset.id)">Edit</button>' +
    '<button class="btn btn-danger" data-id="' + esc(o.id) + '" onclick="deleteOrder(this.dataset.id)">Delete</button>' +
    '</div>'
  );
  detail.innerHTML = html.join('');
}

function copyApprovalLink(id) {
  const o = orders.find(x => x.id === id);
  if (!o) return;
  const url = SITE_URL + '/approve.html?t=' + encodeURIComponent(o.approval_token || '');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(
      () => alert('Link copied. Send it to your client.'),
      () => prompt('Copy this link:', url)
    );
  } else {
    prompt('Copy this link:', url);
  }
}

async function sendApprovalLink(id) {
  if (sendingApprovalId === id) return;
  if (!currentUser) { alert('Please sign in again.'); return; }
  const o = orders.find(x => x.id === id);
  if (!o) return;
  if (!o.client_email) {
    alert('Add a client email first (Edit → Client Email).');
    return;
  }
  sendingApprovalId = id;
  try {
    const { data, error } = await db.functions.invoke('send-approval', { body: { order_id: o.id } });
    if (error) {
      alert('Send failed: ' + (error.message || 'unknown error'));
      return;
    }
    if (!data) {
      alert('Send failed: no response from server.');
      return;
    }
    if (data.ok === true) {
      alert('Approval link sent to client.');
      return;
    }
    const url = data.approval_url || SITE_URL + '/approve.html?t=' + encodeURIComponent(o.approval_token || '');
    alert('Email was NOT sent.\n\n' + (data.error || 'Email is not configured.') + '\n\nYou can copy the approval link and send it manually:\n\n' + url);
  } catch (err) {
    alert('Send failed: ' + (err && err.message ? err.message : 'unexpected error'));
  } finally {
    sendingApprovalId = null;
  }
}

async function updateStatus(id, status) {
  if (!currentUser) { alert('Please sign in again.'); return; }
  if (inFlight.has(id)) return;
  inFlight.add(id);
  try {
    const { error } = await db.from('change_orders').update({ status }).eq('id', id);
    if (error) { alert('Could not update status: ' + error.message); return; }
    await refreshOrders();
  } catch (err) {
    alert('Could not update status: ' + (err && err.message ? err.message : 'unexpected error'));
  } finally {
    inFlight.delete(id);
  }
}

async function deleteOrder(id) {
  if (!currentUser) { alert('Please sign in again.'); return; }
  if (inFlight.has(id)) return;
  if (!confirm('Delete this change order?')) return;
  inFlight.add(id);
  try {
    const { error } = await db.from('change_orders').delete().eq('id', id);
    if (error) { alert('Could not delete order: ' + error.message); return; }
    selectedId = null;
    await refreshOrders();
  } catch (err) {
    alert('Could not delete order: ' + (err && err.message ? err.message : 'unexpected error'));
  } finally {
    inFlight.delete(id);
  }
}

// ==========================================
// 7. MODAL
// ==========================================
function isVerifiedPro() {
  return !profileLoadError && currentProfile && currentProfile.plan_status === 'pro';
}

function openModal() {
  if (!currentUser) { alert('Please sign in again.'); return; }
  if (!isVerifiedPro() && orders.length >= 3) {
    if (profileLoadError) {
      alert('Could not verify your subscription. Free plan limit is 3 change orders. Reload to retry, or upgrade to Pro.');
    } else {
      alert('Free plan limit reached (3 orders). Upgrade to Pro for unlimited orders.');
    }
    return;
  }
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  const title = document.getElementById('modal-title');
  if (title) title.innerText = 'Log New Change Order';
  set('f-id', ''); set('f-project', ''); set('f-desc', ''); set('f-amount', '');
  set('f-status', 'Active'); set('f-date', localToday()); set('f-client-name', ''); set('f-client-email', '');
  const modal = document.getElementById('modal');
  if (modal) modal.classList.remove('hidden');
}

function openEditModal(id) {
  const o = orders.find(x => x.id === id);
  if (!o) return;
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  const title = document.getElementById('modal-title');
  if (title) title.innerText = 'Edit Change Order';
  set('f-id', o.id); set('f-project', o.project || ''); set('f-desc', o.description || '');
  set('f-amount', o.amount == null ? '' : o.amount); set('f-status', o.status || 'Active');
  set('f-date', isoToDateInput(o.due_date)); set('f-client-name', o.client_name || ''); set('f-client-email', o.client_email || '');
  const modal = document.getElementById('modal');
  if (modal) modal.classList.remove('hidden');
}

function closeModal() {
  const modal = document.getElementById('modal');
  if (modal) modal.classList.add('hidden');
}

async function saveOrder() {
  if (savingOrder) return;
  if (!currentUser) { alert('Please sign in again.'); return; }
  const idEl = document.getElementById('f-id');
  const projectEl = document.getElementById('f-project');
  const descEl = document.getElementById('f-desc');
  const amountEl = document.getElementById('f-amount');
  const statusEl = document.getElementById('f-status');
  const dateEl = document.getElementById('f-date');
  const cnEl = document.getElementById('f-client-name');
  const ceEl = document.getElementById('f-client-email');

  const id = idEl ? idEl.value : '';
  const project = projectEl ? projectEl.value.trim() : '';
  const description = descEl ? descEl.value.trim() : '';
  const amount = amountEl ? Number(amountEl.value) : NaN;
  const status = statusEl ? statusEl.value : 'Active';
  const dateVal = dateEl ? dateEl.value : '';
  const due_date = dateInputToIso(dateVal);
  const client_name = cnEl ? (cnEl.value.trim() || null) : null;
  const client_email = ceEl ? (ceEl.value.trim() || null) : null;

  if (!project || !description || !amount || amount <= 0) return alert('Fill in project, description, and a valid amount.');
  if (client_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(client_email)) return alert('Client email is not valid.');
  if (!id && !isVerifiedPro() && orders.length >= 3) {
    if (profileLoadError) return alert('Could not verify your subscription. Free plan limit is 3 change orders. Reload to retry, or upgrade to Pro.');
    return alert('Free plan limit reached (3 orders). Upgrade to Pro.');
  }

  const payload = { project, description, amount, status, due_date, user_id: currentUser.id, client_name, client_email };
  savingOrder = true;
  const saveBtn = document.getElementById('modal-save-btn');
  if (saveBtn) saveBtn.disabled = true;

  try {
    const res = id
      ? await db.from('change_orders').update(payload).eq('id', id)
      : await db.from('change_orders').insert([payload]);
    if (res.error) { alert('Could not save change order: ' + res.error.message); return; }
    closeModal();
    await refreshOrders();
  } catch (err) {
    alert('Could not save change order: ' + (err && err.message ? err.message : 'unexpected error'));
  } finally {
    savingOrder = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

// ==========================================
// 8. CHANGE ORDER SUMMARY (printable)
// ==========================================
function generateDisputePacket(id) {
  const o = orders.find(x => x.id === id);
  if (!o) return;
  const win = window.open('', '_blank');
  if (!win) { alert('Unable to open the summary window. Please allow popups for this site, or use CSV export instead.'); return; }

  const days = Math.max(1, Math.floor((Date.now() - new Date(o.created_at).getTime()) / 86400000));
  const amountStr = formatMoneyExact(o.amount, o.currency);
  const dueStr = o.due_date ? formatDateOnly(o.due_date) : '—';
  const html = [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Change Order Summary — ' + esc(o.project) + '</title>',
    '<style>*{box-sizing:border-box}body{font-family:Georgia,serif;max-width:760px;margin:40px auto;padding:0 24px;color:#111;line-height:1.55}h1{font-size:22px;margin-bottom:4px}.sub{color:#555;font-size:12px;margin-bottom:26px}h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;border-bottom:1px solid #ddd;padding-bottom:5px;margin:22px 0 12px;color:#333}table{width:100%;border-collapse:collapse;font-size:13px}td{padding:7px 0;border-bottom:1px solid #eee;vertical-align:top}td:first-child{color:#555;width:190px;font-weight:bold}footer{margin-top:34px;border-top:1px solid #ccc;padding-top:10px;font:11px monospace;color:#666}</style></head><body>',
    '<h1>CHANGE ORDER SUMMARY</h1>',
    '<div class="sub">Generated ' + new Date().toLocaleString() + ' · ChangeOrder Tracker</div>',
    '<h2>Contractor</h2><table><tr><td>Company</td><td>______________________________</td></tr><tr><td>Contact</td><td>______________________________</td></tr><tr><td>Address</td><td>______________________________</td></tr><tr><td>Phone / Email</td><td>______________________________</td></tr><tr><td>License #</td><td>______________________________</td></tr></table>',
    '<h2>Client</h2><table><tr><td>Client / Owner</td><td>' + esc(o.client_name || '____________________') + '</td></tr><tr><td>Client Email</td><td>' + esc(o.client_email || '____________________') + '</td></tr></table>',
    '<h2>Change Order Details</h2><table>',
    '<tr><td>Reference ID</td><td>' + esc(coReference(o.id)) + '</td></tr>',
    '<tr><td>Project</td><td>' + esc(o.project) + '</td></tr>',
    '<tr><td>Scope / Reason</td><td>' + esc(o.description) + '</td></tr>',
    '<tr><td>Amount</td><td>' + amountStr + '</td></tr>',
    '<tr><td>Currency</td><td>' + esc(o.currency || 'USD') + '</td></tr>',
    '<tr><td>Status</td><td>' + esc(o.status) + '</td></tr>',
    '<tr><td>Logged Date</td><td>' + new Date(o.created_at).toLocaleDateString() + '</td></tr>',
    '<tr><td>Contractual Due Date</td><td>' + dueStr + '</td></tr>',
    '<tr><td>Days Outstanding</td><td>' + days + ' day(s)</td></tr>',
    o.approved_at ? '<tr><td>Approved By</td><td>' + esc(o.approved_by || '—') + ' · ' + new Date(o.approved_at).toLocaleString() + '</td></tr>' : '',
    o.paid_at ? '<tr><td>Paid On</td><td>' + new Date(o.paid_at).toLocaleString() + '</td></tr>' : '',
    '</table>',
    '<footer>This summary is an internal record exported from ChangeOrder Tracker. It is not a legal notice. Print or Save as PDF for your records.</footer>',
    '</body></html>'
  ].join('');

  try {
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(() => { try { win.print(); } catch (e) {} }, 400);
  } catch (err) {
    console.error('Failed to write summary window', err);
    alert('Unable to render the summary. Please try again.');
  }
}

// ==========================================
// 9. CSV EXPORT
// ==========================================
function exportCSV() {
  if (orders.length === 0) { alert('No orders to export.'); return; }
  const cols = ['ID', 'Project', 'Description', 'Amount', 'Currency', 'Status', 'Direction', 'Client Name', 'Client Email', 'Created', 'Due Date', 'Approved By', 'Approved At', 'Paid At'];
  const rows = [cols];
  for (const o of orders) {
    rows.push([o.id || '', o.project || '', o.description || '', o.amount == null ? '' : o.amount, o.currency || 'USD', o.status || '', o.direction || 'owner', o.client_name || '', o.client_email || '', o.created_at || '', o.due_date || '', o.approved_by || '', o.approved_at || '', o.paid_at || '']);
  }
  const csv = rows.map(r => r.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'change-orders-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);
}

// ==========================================
// 10. INIT
// ==========================================
(function initWiring() {
  const searchEl = document.getElementById('search');
  if (searchEl) {
    searchEl.addEventListener('input', (e) => {
      currentSearch = e.target.value || '';
      renderList();
    });
  }
  const modal = document.getElementById('modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target.id === 'modal') closeModal();
    });
  }
})();