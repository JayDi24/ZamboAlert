// ── ZamboAlert Admin Control Dashboard Logic ────────────────────────────────
//
// Names, emails and ID numbers come from public sign-up forms. Never put them
// into innerHTML: this page holds the admin key, so injected HTML could steal
// it. Use el() / textContent / element properties instead.

// Admin API key: kept for this browser tab only.
const KEY_STORAGE = 'ZAMBO_ADMIN_KEY';
localStorage.removeItem(KEY_STORAGE); // older versions of this page stored it permanently

function getAdminKey() {
  return sessionStorage.getItem(KEY_STORAGE) || '';
}

let rescuers = [];
let officials = [];
let currentFilter = 'all';

// DOM Elements
const keyPanel = document.getElementById('keyPanel');
const keyForm = document.getElementById('keyForm');
const keyInput = document.getElementById('adminKey');
const keyMessage = document.getElementById('keyMessage');
const adminContent = document.getElementById('adminContent');
const viewTabs = document.querySelectorAll('.view-tab');
const officialList = document.getElementById('officialList');
const officialEmpty = document.getElementById('officialEmpty');
const officialCount = document.getElementById('officialCount');
const rescuerGrid = document.getElementById('rescuerGrid');
const emptyState = document.getElementById('emptyState');
const refreshBtn = document.getElementById('refreshBtn');
const searchInput = document.getElementById('searchInput');
const filterTabs = document.querySelectorAll('.filter-tab');
const listCount = document.getElementById('listCount');

const statPending = document.getElementById('statPending');
const statApproved = document.getElementById('statApproved');
const statTotal = document.getElementById('statTotal');

/** Creates an element; `text` is always inserted as plain text. */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function actionButton(label, className, onClick) {
  const button = el('button', `btn ${className}`, label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await onClick();
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

// Toast Notification Function
function showToast(message, type = 'success') {
  const container = document.getElementById('toastContainer');
  const toast = el('div', `toast toast-${type}`, message);
  container.appendChild(toast);

  // Animate Entry
  setTimeout(() => toast.classList.add('show'), 10);

  // Remove Toast
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

// ── Locking & requests ──────────────────────────────────────────────────────

/** Forgets the key, drops all loaded account data and shows the key form. */
function lock(message) {
  sessionStorage.removeItem(KEY_STORAGE);
  rescuers = [];
  officials = [];
  officialList.replaceChildren();
  rescuerGrid.replaceChildren();
  statPending.textContent = statApproved.textContent = statTotal.textContent = '-';
  closeImageModal();
  document.getElementById('modalImage').removeAttribute('src');
  showKeyPanel(message);
}

function showKeyPanel(message) {
  keyMessage.textContent = message;
  keyPanel.classList.remove('hidden');
  adminContent.classList.add('hidden');
  refreshBtn.classList.add('hidden');
}

function showContent() {
  keyMessage.textContent = '';
  keyPanel.classList.add('hidden');
  adminContent.classList.remove('hidden');
  refreshBtn.classList.remove('hidden');
}

/** Calls an admin route. Throws an Error whose message can be shown to the user. */
async function adminFetch(path, options = {}) {
  const key = getAdminKey();
  let res;
  try {
    res = await fetch(path, { ...options, headers: key ? { 'X-Admin-Key': key } : {} });
  } catch (e) {
    throw new Error('Cannot reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => null);

  if (res.status === 401) {
    const message = key ? 'Wrong admin key. Try again.' : 'Enter the admin key to continue.';
    lock(message);
    throw new Error(message);
  }
  // A 503 with a JSON error means ADMIN_API_KEY is not set; a plain 503 is the host waking up.
  if (res.status === 503 && data && data.error) {
    lock(data.error);
    throw new Error(data.error);
  }
  if (!res.ok || data === null) {
    throw new Error((data && data.error) || `Request failed (${res.status}). Try again.`);
  }
  return data;
}

/** Loads everything. Returns true on success; otherwise shows why. */
async function loadAll() {
  try {
    const [officialRows, stats, rescuerRows] = await Promise.all([
      adminFetch('/api/admin/officials'),
      adminFetch('/api/admin/stats'),
      adminFetch('/api/admin/rescuers'),
    ]);
    officials = officialRows;
    rescuers = rescuerRows;
    statPending.textContent = stats.pendingRescuers;
    statApproved.textContent = stats.approvedRescuers;
    statTotal.textContent = stats.totalRescuers;
    renderOfficials();
    renderRescuers();
    showContent();
    return true;
  } catch (error) {
    console.error('Error loading admin data:', error);
    if (adminContent.classList.contains('hidden')) {
      showKeyPanel(error.message);
    } else {
      showToast(error.message, 'error');
    }
    return false;
  }
}

/** Runs an approve/reject request, reports the result and reloads the lists. */
async function runAction(path, fallbackMessage, type = 'success') {
  try {
    const data = await adminFetch(path, { method: 'POST' });
    showToast(data.message || fallbackMessage, type);
  } catch (error) {
    console.error('Admin action failed:', error);
    showToast(error.message, 'error');
    if (!keyPanel.classList.contains('hidden')) return; // locked: nothing to reload
  }
  await loadAll();
}

// ── Barangay officials ──────────────────────────────────────────────────────

// Only an explicit 0 means pending; older accounts without a value are approved.
function isPending(official) {
  return official.official_approved === 0;
}

function renderOfficials() {
  const sorted = [...officials].sort((a, b) => Number(isPending(b)) - Number(isPending(a)));
  const pendingCount = officials.filter(isPending).length;

  officialCount.textContent = `${pendingCount} Pending`;
  officialList.replaceChildren(...sorted.map(officialRow));
  officialEmpty.classList.toggle('hidden', sorted.length > 0);
}

function officialRow(official) {
  const pending = isPending(official);
  const row = el('div', 'official-row');

  const meta = el('div', 'profile-meta official-meta');
  meta.append(el('h4', '', official.name), el('span', 'email', official.email));
  if (pending && !official.is_verified) {
    meta.append(el('span', 'phone', 'Email not verified yet'));
  }

  row.append(meta, el('span', `official-status ${pending ? 'badge-pending' : 'badge-approved'}`,
    pending ? 'PENDING' : 'APPROVED'));

  const actions = el('div', 'official-actions');
  if (pending) {
    const base = `/api/admin/officials/${encodeURIComponent(official.id)}`;
    actions.append(
      actionButton('Approve', 'btn-primary', () => runAction(`${base}/approve`, 'Barangay official approved.')),
      actionButton('Reject', 'btn-danger', async () => {
        if (!confirm(`Reject ${official.name} (${official.email})? This deletes the registration.`)) return;
        await runAction(`${base}/reject`, 'Registration rejected.', 'info');
      }),
    );
  }
  row.append(actions);
  return row;
}

// ── Rescuers ────────────────────────────────────────────────────────────────

// Render Rescuers Card Grid
function renderRescuers() {
  const query = searchInput.value.toLowerCase().trim();

  // Filter list
  const filtered = rescuers.filter(r => {
    // 1. Status Filter (the server sends 1 / 0 / null)
    if (currentFilter === 'pending' && r.isRescuerVerified) return false;
    if (currentFilter === 'approved' && !r.isRescuerVerified) return false;

    // 2. Search query filter
    if (query) {
      const fullName = `${r.firstName} ${r.lastName}`.toLowerCase();
      const email = (r.email || '').toLowerCase();
      const idNum = (r.idNumber || '').toLowerCase();
      return fullName.includes(query) || email.includes(query) || idNum.includes(query);
    }

    return true;
  });

  // Update List Count badge
  listCount.textContent = `${filtered.length} Listed`;

  rescuerGrid.replaceChildren(...filtered.map(rescuerCard));
  emptyState.classList.toggle('hidden', filtered.length > 0);
}

function idPhoto(uri, caption, className) {
  const img = el('img', className);
  img.src = uri;
  img.alt = caption;
  img.addEventListener('click', () => viewImage(uri, caption));
  return img;
}

function idSide(label, uri, caption) {
  const wrapper = el('div', 'id-image-wrapper');
  wrapper.append(
    el('span', '', label),
    uri ? idPhoto(uri, caption, 'id-image-preview')
      : el('div', 'id-image-missing', `No ${label === 'FRONT SIDE' ? 'Front' : 'Back'} Photo`),
  );
  return wrapper;
}

function infoLine(label, value) {
  const line = el('p', '', `${label}: `);
  line.append(el('strong', '', value));
  return line;
}

function rescuerCard(rescuer) {
  const firstName = rescuer.firstName || '';
  const lastName = rescuer.lastName || '';
  const fullName = `${firstName} ${lastName}`;
  const idType = rescuer.idType || 'Barangay ID';
  const isApproved = Boolean(rescuer.isRescuerVerified);

  let statusText = 'PENDING';
  let statusClass = 'badge-pending';
  if (isApproved) {
    statusText = 'APPROVED';
    statusClass = 'badge-approved';
  } else if (!rescuer.isVerified) {
    statusText = 'UNVERIFIED EMAIL';
    statusClass = 'badge-unverified';
  }

  const card = el('div', 'rescuer-card');

  const header = el('div', 'rescuer-card-header');
  const meta = el('div', 'profile-meta');
  meta.append(el('h4', '', fullName), el('span', 'email', rescuer.email), el('span', 'phone', rescuer.contactNumber));
  header.append(el('div', 'avatar-circle', `${firstName[0] || ''}${lastName[0] || ''}`.toUpperCase()), meta);

  const credentials = el('div', 'credentials-info');
  credentials.append(infoLine('ID Provided', idType), infoLine('ID Number', rescuer.idNumber || 'N/A'));

  // Simulated official Barangay ID graphic preview
  const preview = el('div', 'id-card-preview');
  const previewHeader = el('div', 'id-card-header');
  const headerText = el('div', 'id-header-text');
  headerText.append(el('h5', '', 'Republic of the Philippines'), el('p', '', `Official ${idType} Badge`));
  previewHeader.append(el('div', 'id-seal'), headerText);

  const body = el('div', 'id-body');
  const photo = el('div', 'id-photo-placeholder');
  if (rescuer.idFrontUri) {
    photo.append(idPhoto(rescuer.idFrontUri, `${fullName} - ID Front`, 'id-photo-thumb'));
  }
  const details = el('div', 'id-details-graph');
  details.append(
    el('h6', '', `${lastName.toUpperCase()}, ${firstName}`),
    el('p', '', `ID NO: ${rescuer.idNumber || 'BRGY-00000'}`),
    el('p', '', 'TITLE: Barangay Emergency Responder'),
    el('div', 'id-barcode'),
  );
  body.append(photo, details);
  preview.append(previewHeader, body);

  // Real uploaded ID photos preview
  const images = el('div', 'id-images-row');
  images.append(
    idSide('FRONT SIDE', rescuer.idFrontUri, `${fullName} - ID Front`),
    idSide('BACK SIDE', rescuer.idBackUri, `${fullName} - ID Back`),
  );

  const base = `/api/admin/rescuers/${encodeURIComponent(rescuer.id)}`;
  const actions = el('div', 'card-actions');
  actions.append(isApproved
    ? actionButton('Revoke Status', 'btn-danger', async () => {
      if (!confirm('Are you sure you want to revoke verification for this rescuer? They will no longer be able to log in.')) return;
      await runAction(`${base}/reject`, 'Rescuer status revoked.', 'info');
    })
    : actionButton('Approve', 'btn-primary', () => runAction(`${base}/approve`, 'Rescuer approved successfully.')));

  card.append(el('span', `status-badge ${statusClass}`, statusText), header, credentials, preview, images, actions);
  return card;
}

// ── Event Listeners ─────────────────────────────────────────────────────────

keyForm.addEventListener('submit', async event => {
  event.preventDefault();
  const key = keyInput.value.trim();
  if (!key) return showKeyPanel('Enter the admin key to continue.');
  // HTTP headers cannot carry other characters (e.g. curly quotes from a copy-paste).
  if (/[^\x20-\x7e]/.test(key)) return showKeyPanel('The key has unusual characters. Copy it again.');

  sessionStorage.setItem(KEY_STORAGE, key);
  keyMessage.textContent = 'Checking… the server may take a minute to wake up.';
  if (await loadAll()) keyInput.value = '';
});

refreshBtn.addEventListener('click', async () => {
  refreshBtn.disabled = true;
  if (await loadAll()) showToast('Lists refreshed.', 'info');
  refreshBtn.disabled = false;
});

viewTabs.forEach(tab => {
  tab.addEventListener('click', () => {
    viewTabs.forEach(t => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.view-panel').forEach(panel => {
      panel.classList.toggle('hidden', panel.id !== tab.getAttribute('data-view'));
    });
  });
});

searchInput.addEventListener('input', renderRescuers);

filterTabs.forEach(tab => {
  tab.addEventListener('click', () => {
    filterTabs.forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    currentFilter = tab.getAttribute('data-filter');
    renderRescuers();
  });
});

// Initialization load (works without a key only on a local dev server)
window.addEventListener('DOMContentLoaded', loadAll);

// Image Lightbox Functions
function viewImage(src, caption) {
  const modal = document.getElementById('imageModal');
  const modalImg = document.getElementById('modalImage');
  const captionText = document.getElementById('modalCaption');

  modal.classList.remove('hidden');
  modalImg.src = src;
  captionText.textContent = caption || 'ID Preview';
}

function closeImageModal() {
  const modal = document.getElementById('imageModal');
  modal.classList.add('hidden');
}
