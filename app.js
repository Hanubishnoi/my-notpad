// ============================================================================
// LexiVault — Personal Knowledge & Notes Workspace
// ============================================================================

const DEFAULT_ACCOUNT = {
  fullName: 'Hanu',
  username: 'hanu',
  password: 'bishnoi'
};

const DATA_CACHE_KEY = 'lexivault_website_data_v4';
const SESSION_KEY = 'lexivault_active_session_v4';
const GH_CFG_KEY = 'lexivault_github_repo_cfg_v4';
const THEME_KEY = 'lexivault_theme_v4';
const INACTIVITY_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000; // 7 days inactivity auto-logout

const WORD_COLORS = [
  '#000000', '#ffffff', '#ef4444', '#f97316', '#facc15', '#22c55e', '#06b6d4', '#3b82f6',
  '#6366f1', '#a855f7', '#ec4899', '#64748b', '#991b1b', '#9a3412', '#166534', '#1e40af'
];

let isAuthenticated = false;
let userData = { folders: [], notes: [] };
let pdfBlobsStore = {}; // On-demand PDF storage keyed by pdfId
let linkHideTimer = null;

let uiState = {
  activeView: 'all',
  activeFolderId: null,
  activeNoteId: null,
  isEditMode: true,
  hasUnsavedChanges: false,
  savedRange: null,
  hoveredAnchor: null,
  editingFolderId: null,
  selectedFolderColor: '#eab308',
  freehandSeries: [{ name: 'Curve 1', pts: [] }],
  activeFreehandIdx: 0
};

let currentWordTextColor = '#ef4444';
let currentWordHighlightColor = '#facc15';

// ============================================================================
// INITIALIZATION & SINGLE PERMANENT ACCOUNT LOGIN
// ============================================================================
window.addEventListener('DOMContentLoaded', () => {
  applySavedTheme();
  buildWordColorPalettes();
  loadGitHubConfigFields();
  checkExistingSession();
  setupActivityTracker();
  setupEditorBehaviors();
  if (window.lucide && typeof lucide.createIcons === 'function') {
    lucide.createIcons();
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
});

function toggleLoginPassword() {
  const inp = document.getElementById('login-password');
  const icon = document.getElementById('pass-eye-icon');
  if (inp.type === 'password') {
    inp.type = 'text';
    icon.setAttribute('data-lucide', 'eye-off');
  } else {
    inp.type = 'password';
    icon.setAttribute('data-lucide', 'eye');
  }
  if (window.lucide) lucide.createIcons();
}

async function handleLogin(e) {
  e.preventDefault();
  const username = document.getElementById('login-username').value.trim().toLowerCase();
  const password = document.getElementById('login-password').value;
  const errBox = document.getElementById('login-error');

  if (username !== DEFAULT_ACCOUNT.username) {
    errBox.textContent = 'User not found. Please enter the valid User ID.';
    errBox.classList.remove('hidden');
    return;
  }

  if (password !== DEFAULT_ACCOUNT.password) {
    errBox.textContent = 'Incorrect password. Please try again.';
    errBox.classList.remove('hidden');
    return;
  }

  errBox.classList.add('hidden');
  const now = Date.now();
  localStorage.setItem(SESSION_KEY, JSON.stringify({
    username: DEFAULT_ACCOUNT.username,
    lastActiveAt: now,
    expiresAt: now + INACTIVITY_TIMEOUT_MS
  }));
  await bootWorkspace();
}

function setupActivityTracker() {
  let lastThrottle = 0;
  const onActivity = () => {
    const now = Date.now();
    if (now - lastThrottle < 30000) return;
    lastThrottle = now;
    try {
      const sess = JSON.parse(localStorage.getItem(SESSION_KEY));
      if (!sess) return;
      if (now - (sess.lastActiveAt || now) > INACTIVITY_TIMEOUT_MS) {
        logoutUser();
        return;
      }
      sess.lastActiveAt = now;
      sess.expiresAt = now + INACTIVITY_TIMEOUT_MS;
      localStorage.setItem(SESSION_KEY, JSON.stringify(sess));
    } catch {}
  };

  ['click', 'keydown', 'mousemove', 'touchstart', 'scroll'].forEach(evt => {
    window.addEventListener(evt, onActivity, { passive: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isAuthenticated) {
      try {
        const sess = JSON.parse(localStorage.getItem(SESSION_KEY));
        if (!sess || Date.now() - sess.lastActiveAt > INACTIVITY_TIMEOUT_MS) logoutUser();
      } catch {}
    }
  });
}

async function checkExistingSession() {
  try {
    const sess = JSON.parse(localStorage.getItem(SESSION_KEY));
    if (!sess || sess.username !== DEFAULT_ACCOUNT.username) return;
    if (Date.now() - (sess.lastActiveAt || 0) > INACTIVITY_TIMEOUT_MS) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    sess.lastActiveAt = Date.now();
    sess.expiresAt = Date.now() + INACTIVITY_TIMEOUT_MS;
    localStorage.setItem(SESSION_KEY, JSON.stringify(sess));
    await bootWorkspace();
  } catch {}
}

// ============================================================================
// WEBSITE DATA ENGINE (LOADS FROM WEBSITE data.json + GITHUB REPO SYNC)
// ============================================================================
function getDefaultWorkspaceData() {
  return {
    version: 1,
    updatedAt: Date.now(),
    folders: [
      { id: 'fld_general', name: 'General Notes', parentId: null, color: '#eab308' }
    ],
    notes: [
      {
        id: 'note_welcome_hanu',
        title: 'Welcome, Hanu',
        content: '<p>Your workspace is ready. Use the toolbar above to format text, adjust line spacing, build graphs, attach PDFs, and organize your folders.</p>',
        folderId: 'fld_general',
        pinned: true,
        trashed: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
    ],
    pdfs: {}
  };
}

async function loadWorkspaceFromWebsite() {
  let localCache = null;
  try {
    localCache = JSON.parse(localStorage.getItem(DATA_CACHE_KEY));
  } catch {}

  let websiteData = null;
  // 1. Try fetching directly from hosted website data.json (works on GitHub Pages / any web host)
  try {
    const res = await fetch('./data.json?t=' + Date.now(), { cache: 'no-store' });
    if (res.ok) {
      websiteData = await res.json();
    }
  } catch {}

  // 2. Also check GitHub API if configured for live cross-device sync
  const gh = getGitHubConfig();
  if (gh.owner && gh.repo && gh.token) {
    try {
      const apiUrl = `https://api.github.com/repos/${gh.owner}/${gh.repo}/contents/data.json?ref=${gh.branch || 'main'}`;
      const res = await fetch(apiUrl, {
        headers: {
          'Authorization': `Bearer ${gh.token}`,
          'Accept': 'application/vnd.github+json'
        }
      });
      if (res.ok) {
        const meta = await res.json();
        const decoded = decodeURIComponent(escape(atob(meta.content.replace(/\n/g, ''))));
        const ghData = JSON.parse(decoded);
        if (!websiteData || (ghData.updatedAt || 0) >= (websiteData.updatedAt || 0)) {
          websiteData = ghData;
        }
      }
    } catch (e) {
      console.warn('GitHub API fetch fallback:', e);
    }
  }

  // Pick newest between website data.json and local browser cache
  let chosen = websiteData || localCache || getDefaultWorkspaceData();
  if (websiteData && localCache && (localCache.updatedAt || 0) > (websiteData.updatedAt || 0)) {
    chosen = localCache;
  }

  userData.folders = Array.isArray(chosen.folders) ? chosen.folders : [];
  userData.notes = Array.isArray(chosen.notes) ? chosen.notes : [];
  pdfBlobsStore = chosen.pdfs || {};
  localStorage.setItem(DATA_CACHE_KEY, JSON.stringify({
    version: 1,
    updatedAt: chosen.updatedAt || Date.now(),
    folders: userData.folders,
    notes: userData.notes,
    pdfs: pdfBlobsStore
  }));
}

async function persistUserWorkspace(pushToGitHub = true) {
  const payload = {
    version: 1,
    updatedAt: Date.now(),
    folders: userData.folders,
    notes: userData.notes,
    pdfs: pdfBlobsStore
  };

  try {
    localStorage.setItem(DATA_CACHE_KEY, JSON.stringify(payload));
  } catch (e) {
    console.warn('Storage quota warning:', e);
  }
  updateSmartCounts();

  // Push to GitHub repository data.json if configured so all devices immediately share the exact same website data
  if (pushToGitHub) {
    await pushDataToGitHubRepo(payload);
  }
}

function getGitHubConfig() {
  try {
    return JSON.parse(localStorage.getItem(GH_CFG_KEY) || '{}');
  } catch {
    return {};
  }
}

function loadGitHubConfigFields() {
  const cfg = getGitHubConfig();
  if (cfg.owner) document.getElementById('gh-owner').value = cfg.owner;
  if (cfg.repo) document.getElementById('gh-repo').value = cfg.repo;
  if (cfg.branch) document.getElementById('gh-branch').value = cfg.branch;
  if (cfg.token) document.getElementById('gh-token').value = cfg.token;
  updateSyncStatusBadge();
}

function updateSyncStatusBadge() {
  const badge = document.getElementById('github-sync-status');
  if (!badge) return;
  const cfg = getGitHubConfig();
  if (cfg.owner && cfg.repo && cfg.token) {
    badge.textContent = `Status: Live Sync Active (${cfg.owner}/${cfg.repo})`;
  } else {
    badge.textContent = 'Status: Reading from Website data.json (Add GitHub Token to push from browser)';
  }
}

async function saveGitHubConfigAndSync() {
  const owner = document.getElementById('gh-owner').value.trim();
  const repo = document.getElementById('gh-repo').value.trim();
  const branch = document.getElementById('gh-branch').value.trim() || 'main';
  const token = document.getElementById('gh-token').value.trim();

  localStorage.setItem(GH_CFG_KEY, JSON.stringify({ owner, repo, branch, token }));
  updateSyncStatusBadge();

  if (owner && repo && token) {
    const ok = await pushDataToGitHubRepo({
      version: 1,
      updatedAt: Date.now(),
      folders: userData.folders,
      notes: userData.notes,
      pdfs: pdfBlobsStore
    });
    alert(ok ? 'Synced directly to your GitHub website repository!' : 'Could not sync. Please verify Repository Name, Branch, and Token permissions.');
  } else {
    alert('Settings saved.');
  }
}

async function pushDataToGitHubRepo(payload) {
  const cfg = getGitHubConfig();
  if (!cfg.owner || !cfg.repo || !cfg.token) return false;

  const branch = cfg.branch || 'main';
  const apiUrl = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/data.json`;
  const headers = {
    'Authorization': `Bearer ${cfg.token}`,
    'Accept': 'application/vnd.github+json',
    'Content-Type': 'application/json'
  };

  try {
    let sha = null;
    const getRes = await fetch(`${apiUrl}?ref=${branch}`, { headers });
    if (getRes.ok) {
      const existing = await getRes.json();
      sha = existing.sha;
    }

    const jsonStr = JSON.stringify(payload, null, 2);
    const base64Content = btoa(unescape(encodeURIComponent(jsonStr)));

    const body = {
      message: 'Update LexiVault website data',
      content: base64Content,
      branch
    };
    if (sha) body.sha = sha;

    const putRes = await fetch(apiUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body)
    });
    return putRes.ok;
  } catch (e) {
    console.warn('GitHub push failed:', e);
    return false;
  }
}

async function bootWorkspace() {
  isAuthenticated = true;
  await loadWorkspaceFromWebsite();

  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  document.getElementById('user-display-badge').textContent = DEFAULT_ACCOUNT.fullName;

  renderFolderTree();
  populateFolderSelect();
  renderNoteList();

  const first = userData.notes.find(n => !n.trashed);
  if (first) {
    selectNote(first.id, false);
  } else {
    showEmptyEditor();
  }
  if (window.lucide) lucide.createIcons();
}

function logoutUser() {
  localStorage.removeItem(SESSION_KEY);
  isAuthenticated = false;
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('auth-screen').classList.remove('hidden');
}

function requestResetAccountData() {
  openConfirmModal(
    'Delete All Account Data',
    'This will permanently delete all your notes, folders, and attachments from the website and reset your workspace. Continue?',
    async () => {
      const fresh = getDefaultWorkspaceData();
      userData.folders = fresh.folders;
      userData.notes = fresh.notes;
      pdfBlobsStore = {};
      await persistUserWorkspace(true);
      renderFolderTree();
      populateFolderSelect();
      selectSmartView('all');
      if (userData.notes[0]) selectNote(userData.notes[0].id, false);
    }
  );
}

// ============================================================================
// COLLAPSIBLE SIDEBAR, FOLDERS & SETTINGS VIEW
// ============================================================================
function toggleSidebarSection(bodyId, headerBtn) {
  const body = document.getElementById(bodyId);
  body.classList.toggle('hidden');
  headerBtn.classList.toggle('collapsed');
}

function toggleNoteListPane() {
  const pane = document.getElementById('note-list-pane');
  const expandBtn = document.getElementById('expand-list-btn');
  pane.classList.toggle('hidden');
  expandBtn.classList.toggle('hidden', !pane.classList.contains('hidden'));
}

function renderFolderTree() {
  const container = document.getElementById('folder-tree');
  container.innerHTML = '';

  function buildLevel(parentId, depth = 0) {
    const items = userData.folders.filter(f => (f.parentId || null) === parentId);
    items.forEach(folder => {
      const count = userData.notes.filter(n => !n.trashed && n.folderId === folder.id).length;
      const row = document.createElement('div');
      row.className = 'folder-row' + (uiState.activeView === 'folder' && uiState.activeFolderId === folder.id ? ' active' : '');
      row.style.marginLeft = `${6 + depth * 14}px`;

      row.ondragover = (e) => { e.preventDefault(); row.classList.add('drag-over'); };
      row.ondragleave = () => row.classList.remove('drag-over');
      row.ondrop = async (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const noteId = e.dataTransfer.getData('text/plain');
        const note = userData.notes.find(n => n.id === noteId);
        if (note) {
          note.folderId = folder.id;
          note.trashed = false;
          await persistUserWorkspace();
          renderFolderTree();
          renderNoteList();
        }
      };

      row.onclick = (e) => {
        if (e.target.closest('.folder-actions')) return;
        selectFolderView(folder.id);
      };

      row.innerHTML = `
        <i data-lucide="folder" style="width:15px;height:15px;color:${folder.color || '#eab308'};fill:${folder.color || '#eab308'}33;flex-shrink:0;"></i>
        <span class="folder-name">${escapeHTML(folder.name)}</span>
        <span class="count-pill">${count}</span>
        <div class="folder-actions">
          <button class="icon-btn-sm" title="New Sub-Folder" onclick="openFolderModal(null, '${folder.id}')">
            <i data-lucide="folder-plus" style="width:12px;height:12px;"></i>
          </button>
          <button class="icon-btn-sm" title="Rename Folder" onclick="openFolderModal('${folder.id}')">
            <i data-lucide="pencil" style="width:12px;height:12px;"></i>
          </button>
          <button class="icon-btn-sm" title="Delete Folder" onclick="confirmDeleteFolder('${folder.id}')">
            <i data-lucide="trash-2" style="width:12px;height:12px;color:#ef4444;"></i>
          </button>
        </div>
      `;
      container.appendChild(row);
      buildLevel(folder.id, depth + 1);
    });
  }

  buildLevel(null, 0);
  if (window.lucide) lucide.createIcons();
}

function openFolderModal(editId = null, parentId = null) {
  uiState.editingFolderId = editId;
  const modal = document.getElementById('folder-modal');
  const nameInput = document.getElementById('folder-name-input');
  const parentSelect = document.getElementById('folder-parent-select');

  parentSelect.innerHTML = '<option value="">Root Level (Main Folder)</option>';
  userData.folders.forEach(f => {
    if (f.id !== editId) {
      const opt = document.createElement('option');
      opt.value = f.id;
      opt.textContent = f.name;
      parentSelect.appendChild(opt);
    }
  });

  if (editId) {
    const f = userData.folders.find(x => x.id === editId);
    document.getElementById('folder-modal-title').textContent = 'Edit Folder';
    nameInput.value = f.name;
    parentSelect.value = f.parentId || '';
    uiState.selectedFolderColor = f.color || '#eab308';
  } else {
    document.getElementById('folder-modal-title').textContent = parentId ? 'New Sub-Folder' : 'New Folder';
    nameInput.value = '';
    parentSelect.value = parentId || '';
    uiState.selectedFolderColor = '#eab308';
  }

  document.querySelectorAll('#folder-color-swatches .swatch').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.color === uiState.selectedFolderColor);
    btn.onclick = () => {
      uiState.selectedFolderColor = btn.dataset.color;
      document.querySelectorAll('#folder-color-swatches .swatch').forEach(s => s.classList.remove('active'));
      btn.classList.add('active');
    };
  });

  modal.classList.remove('hidden');
  nameInput.focus();
}

function closeFolderModal() {
  document.getElementById('folder-modal').classList.add('hidden');
}

async function saveFolderModal() {
  const name = document.getElementById('folder-name-input').value.trim();
  if (!name) return;
  const parentId = document.getElementById('folder-parent-select').value || null;

  if (uiState.editingFolderId) {
    const f = userData.folders.find(x => x.id === uiState.editingFolderId);
    if (f) {
      f.name = name;
      f.parentId = parentId;
      f.color = uiState.selectedFolderColor;
    }
  } else {
    userData.folders.push({
      id: 'fld_' + Date.now(),
      name,
      parentId,
      color: uiState.selectedFolderColor
    });
  }

  await persistUserWorkspace();
  renderFolderTree();
  populateFolderSelect();
  closeFolderModal();
}

function confirmDeleteFolder(folderId) {
  const folder = userData.folders.find(f => f.id === folderId);
  openConfirmModal(
    'Delete Folder',
    `Delete "${folder ? folder.name : 'this folder'}"? Notes inside will stay safe in All Notes.`,
    async () => {
      userData.folders.forEach(f => { if (f.parentId === folderId) f.parentId = null; });
      userData.notes.forEach(n => { if (n.folderId === folderId) n.folderId = ''; });
      userData.folders = userData.folders.filter(f => f.id !== folderId);
      if (uiState.activeView === 'folder' && uiState.activeFolderId === folderId) {
        selectSmartView('all');
      }
      await persistUserWorkspace();
      renderFolderTree();
      populateFolderSelect();
      renderNoteList();
    }
  );
}

function populateFolderSelect() {
  const sel = document.getElementById('note-folder-select');
  sel.innerHTML = '<option value="">Uncategorized</option>';
  userData.folders.forEach(f => {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.name;
    sel.appendChild(opt);
  });
}

// ============================================================================
// NOTES LIST, SETTINGS SWITCHING & LAZY MEDIA LOADING
// ============================================================================
function updateSmartCounts() {
  const active = userData.notes.filter(n => !n.trashed);
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  document.getElementById('count-all').textContent = active.length;
  document.getElementById('count-pinned').textContent = active.filter(n => n.pinned).length;
  document.getElementById('count-recent').textContent = active.filter(n => n.updatedAt >= weekAgo).length;
  document.getElementById('count-trash').textContent = userData.notes.filter(n => n.trashed).length;
}

function selectSmartView(view, btnEl = null) {
  uiState.activeView = view;
  uiState.activeFolderId = null;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  else document.querySelector(`.nav-item[data-view="${view}"]`)?.classList.add('active');

  // Ensure middle pane is visible when switching views
  const pane = document.getElementById('note-list-pane');
  const expandBtn = document.getElementById('expand-list-btn');
  pane.classList.remove('hidden');
  expandBtn.classList.add('hidden');

  const names = {
    all: 'All Notes',
    pinned: 'Pinned Notes',
    recent: 'Recent Notes',
    trash: 'Trash',
    settings: 'Settings'
  };
  document.getElementById('current-view-title').textContent = names[view] || 'Notes';

  const isSettings = view === 'settings';
  document.getElementById('search-sort-bar').classList.toggle('hidden', isSettings);
  document.getElementById('notes-container').classList.toggle('hidden', isSettings);
  document.getElementById('settings-panel').classList.toggle('hidden', !isSettings);

  renderFolderTree();
  if (!isSettings) renderNoteList();
  closeMobileDrawers();
  if (window.lucide) lucide.createIcons();
}

function selectFolderView(folderId) {
  uiState.activeView = 'folder';
  uiState.activeFolderId = folderId;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));

  document.getElementById('search-sort-bar').classList.remove('hidden');
  document.getElementById('notes-container').classList.remove('hidden');
  document.getElementById('settings-panel').classList.add('hidden');

  const f = userData.folders.find(x => x.id === folderId);
  document.getElementById('current-view-title').textContent = f ? f.name : 'Folder';
  renderFolderTree();
  renderNoteList();
  closeMobileDrawers();
}

function renderNoteList() {
  updateSmartCounts();
  const container = document.getElementById('notes-container');
  const query = document.getElementById('search-input').value.trim().toLowerCase();
  const sortMode = document.getElementById('sort-select').value;
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

  let list = userData.notes.filter(n => {
    if (uiState.activeView === 'trash') {
      if (!n.trashed) return false;
    } else {
      if (n.trashed) return false;
      if (uiState.activeView === 'pinned' && !n.pinned) return false;
      if (uiState.activeView === 'recent' && n.updatedAt < weekAgo) return false;
      if (uiState.activeView === 'folder' && n.folderId !== uiState.activeFolderId) return false;
    }
    if (query) {
      return (n.title || '').toLowerCase().includes(query) || stripHTML(n.content).toLowerCase().includes(query);
    }
    return true;
  });

  list.sort((a, b) => {
    if (uiState.activeView !== 'trash' && a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (sortMode === 'title-asc') return (a.title || '').localeCompare(b.title || '');
    if (sortMode === 'created-desc') return b.createdAt - a.createdAt;
    return b.updatedAt - a.updatedAt;
  });

  container.innerHTML = '';
  if (list.length === 0) {
    container.innerHTML = `<div style="text-align:center;padding:28px 10px;color:var(--text-muted);font-size:0.82rem;">No notes here yet.</div>`;
    return;
  }

  list.forEach(note => {
    const card = document.createElement('div');
    card.className = 'note-card' + (note.id === uiState.activeNoteId ? ' active' : '');
    card.draggable = true;
    card.ondragstart = (e) => e.dataTransfer.setData('text/plain', note.id);
    card.onclick = () => selectNote(note.id, true);

    const snippet = stripHTML(note.content).slice(0, 85) || 'Empty note';
    card.innerHTML = `
      <div class="note-card-top">
        <span class="note-card-title">${escapeHTML(note.title || 'Untitled Note')}</span>
        ${note.pinned ? `<i data-lucide="pin" style="width:12px;height:12px;color:var(--accent);"></i>` : ''}
      </div>
      <div class="note-card-snippet">${escapeHTML(snippet)}</div>
      <div class="note-card-meta"><span>${formatDate(note.updatedAt)}</span></div>
    `;
    container.appendChild(card);
  });
  if (window.lucide) lucide.createIcons();
}

async function createNewNote() {
  const note = {
    id: 'note_' + Date.now(),
    title: '',
    content: '<p><br></p>',
    folderId: uiState.activeView === 'folder' ? uiState.activeFolderId : '',
    pinned: false,
    trashed: false,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  userData.notes.unshift(note);
  if (uiState.activeView === 'trash' || uiState.activeView === 'settings') selectSmartView('all');
  await persistUserWorkspace();
  renderFolderTree();
  renderNoteList();
  selectNote(note.id, true);
  setEditMode(true);
  document.getElementById('note-title-input').focus();
}

function selectNote(noteId, openMobile = true) {
  const note = userData.notes.find(n => n.id === noteId);
  if (!note) return showEmptyEditor();

  uiState.activeNoteId = note.id;
  uiState.hasUnsavedChanges = false;
  updateSaveBtnState();

  document.getElementById('empty-editor-state').classList.add('hidden');
  document.getElementById('document-scroll-area').classList.remove('hidden');

  document.getElementById('note-title-input').value = note.title || '';
  const editor = document.getElementById('note-content-editor');
  editor.innerHTML = note.content || '';

  // Hydrate deferred images ONLY when this specific note is opened
  editor.querySelectorAll('img[data-lazy-src]').forEach(img => {
    img.src = img.getAttribute('data-lazy-src');
    img.removeAttribute('data-lazy-src');
  });

  document.getElementById('note-folder-select').value = note.folderId || '';
  document.getElementById('note-updated-label').textContent = 'Updated ' + formatDate(note.updatedAt);
  document.getElementById('btn-pin-note').classList.toggle('active', !!note.pinned);

  updateWordStats();
  updateDocumentOutline();
  if (uiState.activeView !== 'settings') renderNoteList();
  if (window.lucide) lucide.createIcons();

  if (openMobile && window.innerWidth <= 900) {
    document.getElementById('editor-pane').classList.add('mobile-active');
  }
}

function showEmptyEditor() {
  uiState.activeNoteId = null;
  document.getElementById('empty-editor-state').classList.remove('hidden');
  document.getElementById('document-scroll-area').classList.add('hidden');
}

function markUnsaved() {
  uiState.hasUnsavedChanges = true;
  updateSaveBtnState();
  updateWordStats();
  updateDocumentOutline();
}

function updateSaveBtnState() {
  const btn = document.getElementById('btn-manual-save');
  btn.classList.toggle('unsaved', uiState.hasUnsavedChanges);
  btn.querySelector('span').textContent = uiState.hasUnsavedChanges ? 'Save*' : 'Saved';
}

async function manualSaveNote() {
  const note = userData.notes.find(n => n.id === uiState.activeNoteId);
  if (!note) return;
  note.title = document.getElementById('note-title-input').value;
  note.content = document.getElementById('note-content-editor').innerHTML;
  note.updatedAt = Date.now();
  uiState.hasUnsavedChanges = false;
  updateSaveBtnState();
  document.getElementById('note-updated-label').textContent = 'Updated ' + formatDate(note.updatedAt);
  await persistUserWorkspace();
  if (uiState.activeView !== 'settings') renderNoteList();
}

function toggleEditReadMode() {
  setEditMode(!uiState.isEditMode);
}

function setEditMode(enableEdit) {
  uiState.isEditMode = enableEdit;
  const editor = document.getElementById('note-content-editor');
  const titleInput = document.getElementById('note-title-input');
  const btn = document.getElementById('btn-toggle-edit-mode');
  const toolbar = document.getElementById('formatting-toolbar');

  editor.contentEditable = enableEdit ? 'true' : 'false';
  titleInput.readOnly = !enableEdit;
  btn.classList.toggle('active', enableEdit);
  btn.querySelector('span').textContent = enableEdit ? 'Editing' : 'Read Mode';
  toolbar.classList.toggle('collapsed', !enableEdit);
}

async function assignNoteFolder(folderId) {
  const note = userData.notes.find(n => n.id === uiState.activeNoteId);
  if (!note) return;
  note.folderId = folderId;
  await persistUserWorkspace();
  renderFolderTree();
  if (uiState.activeView !== 'settings') renderNoteList();
}

async function togglePinCurrentNote() {
  const note = userData.notes.find(n => n.id === uiState.activeNoteId);
  if (!note) return;
  note.pinned = !note.pinned;
  document.getElementById('btn-pin-note').classList.toggle('active', note.pinned);
  await persistUserWorkspace();
  if (uiState.activeView !== 'settings') renderNoteList();
}

function requestDeleteNote() {
  const note = userData.notes.find(n => n.id === uiState.activeNoteId);
  if (!note) return;

  const isPermanent = !!note.trashed;
  openConfirmModal(
    isPermanent ? 'Permanently Delete Note' : 'Move Note to Trash',
    isPermanent
      ? `Permanently delete "${note.title || 'Untitled Note'}"? This cannot be undone.`
      : `Move "${note.title || 'Untitled Note'}" to Trash?`,
    async () => {
      if (!isPermanent) {
        note.trashed = true;
        note.pinned = false;
      } else {
        userData.notes = userData.notes.filter(n => n.id !== note.id);
      }
      await persistUserWorkspace();
      renderFolderTree();
      if (uiState.activeView !== 'settings') renderNoteList();
      const next = userData.notes.find(n => !n.trashed);
      if (next) selectNote(next.id, false);
      else showEmptyEditor();
      backToNoteList();
    }
  );
}

// ============================================================================
// EDITOR BEHAVIORS, RICH PASTE & SELECTION-SCOPED FORMATTING
// ============================================================================
function setupEditorBehaviors() {
  const editor = document.getElementById('note-content-editor');

  let saveTimer;
  editor.addEventListener('input', () => {
    markUnsaved();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => manualSaveNote(), 1400);
  });

  // Preserve Word / Rich-Text Formatting, Headings, Lists, Spacing & Alignment on Paste
  editor.addEventListener('paste', (e) => {
    const htmlData = e.clipboardData && e.clipboardData.getData('text/html');
    if (htmlData) {
      e.preventDefault();
      const cleaned = sanitizeRichPasteHTML(htmlData);
      document.execCommand('insertHTML', false, cleaned);
      markUnsaved();
    }
  });

  editor.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      manualSaveNote();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const sel = window.getSelection();
      if (sel.rangeCount) {
        const block = getParentBlock(sel.anchorNode);
        if (block && /^H[1-3]$/.test(block.tagName)) {
          setTimeout(() => {
            document.execCommand('formatBlock', false, 'P');
            document.getElementById('block-format').value = 'P';
          }, 0);
        }
      }
    }
  });

  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
      uiState.savedRange = sel.getRangeAt(0).cloneRange();
    }
  });

  // Link Hover Tooltip: Opens on hover, stays while hovered, hides 2s after cursor leaves
  editor.addEventListener('mouseover', (e) => {
    const anchor = e.target.closest('a');
    if (anchor && editor.contains(anchor)) {
      cancelLinkTooltipHide();
      uiState.hoveredAnchor = anchor;
      const tip = document.getElementById('link-preview-tooltip');
      const linkEl = document.getElementById('link-preview-anchor');
      const rawHref = anchor.getAttribute('href') || '';
      linkEl.href = rawHref;
      linkEl.textContent = rawHref;
      const rect = anchor.getBoundingClientRect();
      tip.style.top = `${Math.max(55, rect.bottom + 6)}px`;
      tip.style.left = `${Math.min(window.innerWidth - 310, Math.max(12, rect.left))}px`;
      tip.classList.remove('hidden');
    }
  });

  editor.addEventListener('mouseout', (e) => {
    const anchor = e.target.closest('a');
    if (anchor && editor.contains(anchor)) {
      scheduleLinkTooltipHide();
    }
  });

  editor.addEventListener('click', (e) => {
    const anchor = e.target.closest('a');
    if (anchor && (!uiState.isEditMode || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      openFormattedLink(anchor.getAttribute('href'));
    }
  });

  document.getElementById('link-preview-anchor').addEventListener('click', (e) => {
    e.preventDefault();
    const href = e.currentTarget.getAttribute('href');
    openFormattedLink(href);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#link-preview-tooltip') && !e.target.closest('a')) {
      document.getElementById('link-preview-tooltip').classList.add('hidden');
    }
    if (!e.target.closest('.word-color-control')) {
      document.querySelectorAll('.word-palette-popover').forEach(p => p.classList.add('hidden'));
    }
  });
}

function sanitizeRichPasteHTML(rawHtml) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');
  // Strip unsafe scripts/styles/meta tags from Word clipboard while keeping structural tags & inline formatting
  doc.querySelectorAll('script, style, meta, link, xml, o\\:p').forEach(el => {
    if (el.tagName.toLowerCase() === 'o:p') {
      el.replaceWith(...el.childNodes);
    } else {
      el.remove();
    }
  });

  // Normalize Word MsoHeading paragraphs into semantic H1/H2/H3
  doc.querySelectorAll('p').forEach(p => {
    const cls = (p.className || '').toLowerCase();
    if (cls.includes('heading1')) {
      const h = doc.createElement('h1');
      h.innerHTML = p.innerHTML;
      p.replaceWith(h);
    } else if (cls.includes('heading2')) {
      const h = doc.createElement('h2');
      h.innerHTML = p.innerHTML;
      p.replaceWith(h);
    } else if (cls.includes('heading3')) {
      const h = doc.createElement('h3');
      h.innerHTML = p.innerHTML;
      p.replaceWith(h);
    }
  });

  // Keep clean alignment, margin-bottom, line-height, font-weight, font-style, color
  doc.body.querySelectorAll('*').forEach(el => {
    const keptStyles = [];
    if (el.style.textAlign) keptStyles.push(`text-align:${el.style.textAlign}`);
    if (el.style.lineHeight) keptStyles.push(`line-height:${el.style.lineHeight}`);
    if (el.style.marginBottom) keptStyles.push(`margin-bottom:${el.style.marginBottom}`);
    if (el.style.marginLeft) keptStyles.push(`margin-left:${el.style.marginLeft}`);
    if (el.style.fontWeight) keptStyles.push(`font-weight:${el.style.fontWeight}`);
    if (el.style.fontStyle) keptStyles.push(`font-style:${el.style.fontStyle}`);
    if (el.style.textDecoration) keptStyles.push(`text-decoration:${el.style.textDecoration}`);
    if (el.style.color) keptStyles.push(`color:${el.style.color}`);
    if (el.style.backgroundColor) keptStyles.push(`background-color:${el.style.backgroundColor}`);

    el.removeAttribute('class');
    if (keptStyles.length) el.setAttribute('style', keptStyles.join(';'));
    else el.removeAttribute('style');
  });

  return doc.body.innerHTML;
}

function scheduleLinkTooltipHide() {
  cancelLinkTooltipHide();
  linkHideTimer = setTimeout(() => {
    document.getElementById('link-preview-tooltip').classList.add('hidden');
  }, 2000);
}

function cancelLinkTooltipHide() {
  if (linkHideTimer) {
    clearTimeout(linkHideTimer);
    linkHideTimer = null;
  }
}

function openFormattedLink(href) {
  if (!href) return;
  window.open(href, '_blank', 'noopener,noreferrer');
}

function preserveSelection(e) {
  e.preventDefault();
}

function restoreSelection() {
  const editor = document.getElementById('note-content-editor');
  editor.focus();
  if (uiState.savedRange) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(uiState.savedRange);
  }
}

function execEditorCmd(cmd, val = null) {
  restoreSelection();
  document.execCommand(cmd, false, val);
  markUnsaved();
}

function applyBlockFormat(tag) {
  restoreSelection();
  document.execCommand('formatBlock', false, tag);
  markUnsaved();
}

function applySelectionFontFamily(font) {
  restoreSelection();
  const sel = window.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return;
  document.execCommand('fontName', false, font);
  markUnsaved();
}

function stepSelectionFontSize(delta) {
  const inp = document.getElementById('font-size-input');
  const next = Math.min(96, Math.max(8, (parseInt(inp.value, 10) || 16) + delta));
  inp.value = next;
  applySelectionFontSize(next);
}

function applySelectionFontSize(px) {
  restoreSelection();
  const sel = window.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return;

  const editor = document.getElementById('note-content-editor');
  document.execCommand('fontSize', false, '7');
  editor.querySelectorAll('font[size="7"]').forEach(fontEl => {
    const span = document.createElement('span');
    span.style.fontSize = px + 'px';
    span.innerHTML = fontEl.innerHTML;
    fontEl.replaceWith(span);

    const range = document.createRange();
    range.selectNodeContents(span);
    sel.removeAllRanges();
    sel.addRange(range);
    uiState.savedRange = range.cloneRange();
  });
  markUnsaved();
}

function clearSelectionFormatting() {
  restoreSelection();
  document.execCommand('removeFormat', false, null);
  markUnsaved();
}

// ============================================================================
// COLOR PALETTES (VIEWPORT-CLAMPED + CLEAN COLOR REMOVAL)
// ============================================================================
function buildWordColorPalettes() {
  const textGrid = document.getElementById('text-palette-grid');
  const hlGrid = document.getElementById('hl-palette-grid');

  WORD_COLORS.forEach(hex => {
    const c1 = document.createElement('button');
    c1.type = 'button';
    c1.className = 'palette-cell';
    c1.style.background = hex;
    c1.onmousedown = preserveSelection;
    c1.onclick = () => {
      applyWordTextColor(hex);
      document.getElementById('text-color-popover').classList.add('hidden');
    };
    textGrid.appendChild(c1);

    const c2 = document.createElement('button');
    c2.type = 'button';
    c2.className = 'palette-cell';
    c2.style.background = hex;
    c2.onmousedown = preserveSelection;
    c2.onclick = () => {
      applyWordHighlightColor(hex);
      document.getElementById('hl-color-popover').classList.add('hidden');
    };
    hlGrid.appendChild(c2);
  });
}

function toggleColorPalette(id, triggerBtn) {
  const el = document.getElementById(id);
  const wasHidden = el.classList.contains('hidden');
  document.querySelectorAll('.word-palette-popover').forEach(p => p.classList.add('hidden'));
  if (!wasHidden) return;

  el.classList.remove('hidden');
  if (triggerBtn) {
    const rect = triggerBtn.getBoundingClientRect();
    const popW = el.offsetWidth || 220;
    const popH = el.offsetHeight || 220;
    let left = rect.left;
    let top = rect.bottom + 6;

    // Clamp strictly inside viewport so it never goes off-screen on right or bottom
    if (left + popW > window.innerWidth - 10) {
      left = Math.max(10, window.innerWidth - popW - 10);
    }
    if (left < 10) left = 10;

    if (top + popH > window.innerHeight - 10) {
      top = Math.max(10, rect.top - popH - 6);
    }
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }
}

function applyWordTextColor(hex) {
  currentWordTextColor = hex;
  document.getElementById('word-text-color-bar').style.background = hex;
  restoreSelection();
  document.execCommand('foreColor', false, hex);
  markUnsaved();
}

function removeWordTextColor() {
  restoreSelection();
  const sel = window.getSelection();
  if (sel.rangeCount && !sel.isCollapsed) {
    const range = sel.getRangeAt(0);
    const fragment = range.extractContents();
    fragment.querySelectorAll('font[color], span[style*="color"]').forEach(el => {
      el.removeAttribute('color');
      el.style.color = '';
    });
    range.insertNode(fragment);
  }
  document.execCommand('foreColor', false, 'inherit');
  document.getElementById('text-color-popover').classList.add('hidden');
  markUnsaved();
}

function applyWordHighlightColor(hex) {
  currentWordHighlightColor = hex;
  document.getElementById('word-hl-color-bar').style.background = hex;
  restoreSelection();
  document.execCommand('hiliteColor', false, hex);
  markUnsaved();
}

function removeWordHighlightColor() {
  restoreSelection();
  const sel = window.getSelection();
  if (sel.rangeCount && !sel.isCollapsed) {
    const range = sel.getRangeAt(0);
    const fragment = range.extractContents();
    fragment.querySelectorAll('span[style*="background"], mark').forEach(el => {
      el.style.backgroundColor = '';
      el.style.background = '';
    });
    range.insertNode(fragment);
  }
  document.execCommand('hiliteColor', false, 'transparent');
  document.getElementById('hl-color-popover').classList.add('hidden');
  markUnsaved();
}

// ============================================================================
// LINE & PARAGRAPH SPACING CONTROLS
// ============================================================================
function getParentBlock(node) {
  const editor = document.getElementById('note-content-editor');
  let curr = node && node.nodeType === 3 ? node.parentElement : node;
  while (curr && curr !== editor) {
    if (['P', 'DIV', 'H1', 'H2', 'H3', 'BLOCKQUOTE', 'LI'].includes(curr.tagName)) {
      return curr;
    }
    curr = curr.parentElement;
  }
  return null;
}

function setLineHeightSpacing(val) {
  restoreSelection();
  const sel = window.getSelection();
  if (sel.rangeCount) {
    const block = getParentBlock(sel.anchorNode);
    if (block) {
      block.style.lineHeight = val;
    } else {
      document.getElementById('note-content-editor').style.lineHeight = val;
    }
  }
  document.getElementById('spacing-popover').classList.add('hidden');
  markUnsaved();
}

function adjustParagraphGap(deltaPx) {
  restoreSelection();
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  let block = getParentBlock(sel.anchorNode);
  if (!block) {
    document.execCommand('formatBlock', false, 'P');
    block = getParentBlock(window.getSelection().anchorNode);
  }
  if (block) {
    const curr = parseInt(block.style.marginBottom || '0', 10);
    block.style.marginBottom = Math.max(0, curr + deltaPx) + 'px';
  }
  document.getElementById('spacing-popover').classList.add('hidden');
  markUnsaved();
}

function resetParagraphGap() {
  restoreSelection();
  const sel = window.getSelection();
  if (sel.rangeCount) {
    const block = getParentBlock(sel.anchorNode);
    if (block) block.style.marginBottom = '0px';
  }
  document.getElementById('spacing-popover').classList.add('hidden');
  markUnsaved();
}

// ============================================================================
// HYPERLINK POPOVER (SUPPORTS WEB URLS & LOCAL FILE PATHS)
// ============================================================================
function openInlineLinkPopover() {
  const sel = window.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) {
    alert('Select the text first where you want to attach a link.');
    return;
  }
  uiState.savedRange = sel.getRangeAt(0).cloneRange();
  const pop = document.getElementById('inline-link-popover');
  const inp = document.getElementById('inline-link-input');
  inp.value = 'https://';
  pop.classList.remove('hidden');
  inp.focus();
  inp.select();
}

function closeInlineLinkPopover() {
  document.getElementById('inline-link-popover').classList.add('hidden');
}

function normalizeLinkOrLocalPath(raw) {
  const val = raw.trim();
  if (!val) return '';
  if (/^(https?:\/\/|file:\/\/\/|mailto:|tel:)/i.test(val)) return val;
  // Windows local path e.g. C:\Users\... or D:/...
  if (/^[a-zA-Z]:[\\/]/.test(val)) {
    return 'file:///' + val.replace(/\\/g, '/');
  }
  // Unix/Mac/Linux local path e.g. /home/... or /Users/...
  if (val.startsWith('/')) {
    return 'file://' + val;
  }
  return 'https://' + val;
}

function saveInlineLink() {
  const raw = document.getElementById('inline-link-input').value;
  const url = normalizeLinkOrLocalPath(raw);
  if (!url) return closeInlineLinkPopover();

  restoreSelection();
  document.execCommand('createLink', false, url);
  const editor = document.getElementById('note-content-editor');
  editor.querySelectorAll('a').forEach(a => {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
  closeInlineLinkPopover();
  markUnsaved();
}

function editHoveredLink() {
  if (!uiState.hoveredAnchor) return;
  const pop = document.getElementById('inline-link-popover');
  const inp = document.getElementById('inline-link-input');
  const range = document.createRange();
  range.selectNodeContents(uiState.hoveredAnchor);
  uiState.savedRange = range;
  inp.value = uiState.hoveredAnchor.getAttribute('href') || '';
  pop.classList.remove('hidden');
  inp.focus();
}

function unlinkHoveredLink() {
  if (!uiState.hoveredAnchor) return;
  const text = document.createTextNode(uiState.hoveredAnchor.textContent);
  uiState.hoveredAnchor.replaceWith(text);
  document.getElementById('link-preview-tooltip').classList.add('hidden');
  markUnsaved();
}

// ============================================================================
// FRACTIONS, LAZY IMAGES, ON-DEMAND PDF ATTACHMENTS & TWO-COLUMN SPLIT
// ============================================================================
function insertFractionBlock() {
  const html = `<span class="math-frac" contenteditable="false"><span class="math-frac-num" contenteditable="true">a</span><span class="math-frac-den" contenteditable="true">b</span></span>&nbsp;`;
  execEditorCmd('insertHTML', html);
}

function insertImageFromFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    const html = `<figure style="margin:14px 0;text-align:center;"><img src="${e.target.result}" loading="lazy" alt="Image" /></figure><p><br></p>`;
    execEditorCmd('insertHTML', html);
  };
  reader.readAsDataURL(file);
  event.target.value = '';
}

function insertPDFAttachment(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (e) => {
    const pdfId = 'pdf_' + Date.now();
    const sizeKB = Math.max(1, Math.round(file.size / 1024));
    pdfBlobsStore[pdfId] = {
      name: file.name,
      sizeKB,
      dataUrl: e.target.result
    };

    const html = `<div class="pdf-attachment-card" contenteditable="false" data-pdf-id="${pdfId}">
      <div class="pdf-att-info">
        <span class="pdf-att-name">${escapeHTML(file.name)}</span>
        <span class="pdf-att-meta">PDF Document • ${sizeKB} KB (Click Open to load)</span>
      </div>
      <button type="button" class="btn-primary" onclick="openAttachedPDF('${pdfId}')">Open PDF</button>
    </div><p><br></p>`;

    execEditorCmd('insertHTML', html);
    await persistUserWorkspace();
  };
  reader.readAsDataURL(file);
  event.target.value = '';
}

function openAttachedPDF(pdfId) {
  const entry = pdfBlobsStore[pdfId];
  if (!entry || !entry.dataUrl) {
    alert('PDF data not found in this workspace.');
    return;
  }
  document.getElementById('pdf-viewer-title').textContent = entry.name || 'PDF Document';
  document.getElementById('pdf-viewer-frame').src = entry.dataUrl;
  document.getElementById('pdf-viewer-modal').classList.remove('hidden');
}

function closePDFViewerModal() {
  document.getElementById('pdf-viewer-modal').classList.add('hidden');
  document.getElementById('pdf-viewer-frame').src = '';
}

function insertSplitComparison() {
  const html = `
    <div class="split-compare-grid">
      <div class="split-col" data-placeholder="Left column..."></div>
      <div class="split-col" data-placeholder="Right column..."></div>
    </div><p><br></p>`;
  execEditorCmd('insertHTML', html);
}

// ============================================================================
// GRAPH BUILDER (NEGATIVE AXES, FORMULA ANSWERS & CURVE NAMING)
// ============================================================================
function openGraphModal() {
  document.getElementById('graph-modal').classList.remove('hidden');
  loadGraphPreset();
}

function closeGraphModal() {
  document.getElementById('graph-modal').classList.add('hidden');
}

function switchGraphMode() {
  const mode = document.getElementById('graph-mode-select').value;
  document.getElementById('graph-preset-box').classList.toggle('hidden', mode !== 'preset');
  document.getElementById('graph-equation-box').classList.toggle('hidden', mode !== 'equation');
  document.getElementById('graph-points-box').classList.toggle('hidden', mode !== 'points');
  document.getElementById('graph-freehand-box').classList.toggle('hidden', mode !== 'freehand');
  if (mode === 'freehand') {
    const cur = uiState.freehandSeries[uiState.activeFreehandIdx];
    document.getElementById('freehand-curve-name').value = cur ? cur.name : 'Curve 1';
  }
  renderGraphPreview();
}

function loadGraphPreset() {
  const type = document.getElementById('graph-preset-type').value;
  const presets = {
    'supply-demand': {
      title: 'Market Equilibrium (Demand & Supply)',
      y: 'Price (P)', x: 'Quantity (Q)',
      series: [
        { label: 'Demand (D)', color: '#2563eb', pts: [[10, 88], [30, 65], [50, 45], [70, 28], [90, 12]] },
        { label: 'Supply (S)', color: '#dc2626', pts: [[10, 15], [30, 30], [50, 45], [70, 62], [90, 82]] }
      ],
      eq: { x: 50, y: 45, xLabel: 'Q*', yLabel: 'P*' }
    },
    'demand-shift': {
      title: 'Rightward Shift in Demand Curve',
      y: 'Price (P)', x: 'Quantity (Q)',
      series: [
        { label: 'D1', color: '#3b82f6', pts: [[10, 80], [45, 45], [75, 15]] },
        { label: 'D2', color: '#1d4ed8', pts: [[28, 88], [62, 55], [92, 25]] },
        { label: 'Supply (S)', color: '#dc2626', pts: [[12, 15], [45, 45], [62, 55], [88, 80]] }
      ],
      eq: { x: 62, y: 55, xLabel: 'Q2', yLabel: 'P2' }
    },
    'ppc': {
      title: 'Production Possibility Curve (PPC)',
      y: 'Capital Goods', x: 'Consumer Goods',
      series: [
        { label: 'PPC', color: '#7c3aed', pts: [[0, 92], [25, 86], [50, 72], [72, 48], [88, 0]] }
      ],
      eq: { x: 50, y: 72, xLabel: 'X1', yLabel: 'Y1' }
    },
    'islm': {
      title: 'IS-LM Equilibrium',
      y: 'Interest Rate (r)', x: 'National Income (Y)',
      series: [
        { label: 'IS', color: '#059669', pts: [[12, 85], [50, 50], [88, 15]] },
        { label: 'LM', color: '#d97706', pts: [[12, 18], [50, 50], [88, 84]] }
      ],
      eq: { x: 50, y: 50, xLabel: 'Y*', yLabel: 'r*' }
    },
    'cost-curves': {
      title: 'Short-Run Cost Curves (MC & ATC)',
      y: 'Cost / Price', x: 'Output (Q)',
      series: [
        { label: 'ATC', color: '#2563eb', pts: [[12, 82], [32, 54], [55, 44], [78, 56], [92, 76]] },
        { label: 'MC', color: '#dc2626', pts: [[14, 65], [32, 32], [55, 44], [75, 78], [86, 94]] }
      ],
      eq: { x: 55, y: 44, xLabel: 'Qmin', yLabel: 'Cmin' }
    },
    'phillips': {
      title: 'Phillips Curve',
      y: 'Inflation Rate (%)', x: 'Unemployment Rate (%)',
      series: [
        { label: 'SRPC', color: '#e11d48', pts: [[14, 88], [28, 58], [50, 34], [75, 18], [92, 10]] }
      ],
      eq: { x: 28, y: 58, xLabel: 'U1', yLabel: 'π1' }
    },
    'lorenz': {
      title: 'Lorenz Curve',
      y: 'Cumulative Income (%)', x: 'Cumulative Population (%)',
      series: [
        { label: 'Line of Equality', color: '#64748b', pts: [[0, 0], [50, 50], [100, 100]] },
        { label: 'Lorenz Curve', color: '#2563eb', pts: [[0, 0], [30, 10], [60, 28], [85, 56], [100, 100]] }
      ],
      eq: null
    }
  };

  const p = presets[type];
  document.getElementById('graph-title-input').value = p.title;
  document.getElementById('graph-yaxis-input').value = p.y;
  document.getElementById('graph-xaxis-input').value = p.x;
  uiState.currentPresetData = p;
  renderGraphPreview();
}

function renderGraphPreview() {
  const svg = document.getElementById('graph-svg-canvas');
  const mode = document.getElementById('graph-mode-select').value;
  const title = document.getElementById('graph-title-input').value;
  const yLabel = document.getElementById('graph-yaxis-input').value;
  const xLabel = document.getElementById('graph-xaxis-input').value;
  const showGrid = document.getElementById('graph-show-grid').checked;
  const showEq = document.getElementById('graph-show-eq').checked;
  const fullNegAxes = document.getElementById('graph-full-negative-axes').checked;
  const showFormulaAns = document.getElementById('graph-show-formula-answer')?.checked;

  const padL = 68, padR = 36, padT = 44, padB = 56;
  const W = 560, H = 390;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  let seriesList = [];
  let eqPoint = null;
  let formulaSummaryLines = [];

  if (mode === 'preset' && uiState.currentPresetData) {
    seriesList = uiState.currentPresetData.series;
    eqPoint = uiState.currentPresetData.eq;
  } else if (mode === 'equation') {
    const lines = document.getElementById('graph-equations-input').value.split('\n').filter(Boolean);
    const xmin = parseFloat(document.getElementById('eq-xmin').value);
    const xmax = parseFloat(document.getElementById('eq-xmax').value);
    const x0 = isFinite(xmin) ? xmin : 0;
    const x1 = isFinite(xmax) ? xmax : 50;
    const palette = ['#2563eb', '#dc2626', '#059669', '#7c3aed'];

    lines.forEach((expr, idx) => {
      const pts = [];
      for (let i = 0; i <= 30; i++) {
        const xVal = x0 + (i / 30) * (x1 - x0);
        const yVal = evalMathExpr(expr, xVal);
        if (isFinite(yVal)) pts.push([xVal, yVal]);
      }
      if (pts.length > 1) {
        seriesList.push({ label: 'y = ' + expr.trim(), color: palette[idx % palette.length], pts });
        const yStart = evalMathExpr(expr, x0);
        const yEnd = evalMathExpr(expr, x1);
        if (isFinite(yStart) && isFinite(yEnd)) {
          formulaSummaryLines.push(`y=${expr.trim()} → f(${x0})=${roundNum(yStart)}, f(${x1})=${roundNum(yEnd)}`);
        }
      }
    });

    // If two equations are entered, compute approximate intersection point
    if (lines.length >= 2) {
      let bestX = null, bestY = null, minDiff = Infinity;
      for (let i = 0; i <= 200; i++) {
        const xv = x0 + (i / 200) * (x1 - x0);
        const yA = evalMathExpr(lines[0], xv);
        const yB = evalMathExpr(lines[1], xv);
        if (isFinite(yA) && isFinite(yB)) {
          const diff = Math.abs(yA - yB);
          if (diff < minDiff) {
            minDiff = diff;
            bestX = xv;
            bestY = (yA + yB) / 2;
          }
        }
      }
      if (bestX !== null && minDiff < 5) {
        formulaSummaryLines.push(`Intersection ≈ (${roundNum(bestX)}, ${roundNum(bestY)})`);
      }
    }
  } else if (mode === 'points') {
    const lines = document.getElementById('graph-points-input').value.split('\n').filter(Boolean);
    const palette = ['#2563eb', '#dc2626', '#059669', '#d97706'];
    lines.forEach((line, idx) => {
      const [lbl, coordsStr] = line.split('|');
      if (!coordsStr) return;
      const pts = coordsStr.split(';').map(pair => {
        const [x, y] = pair.split(',').map(Number);
        return [x, y];
      }).filter(p => isFinite(p[0]) && isFinite(p[1]));
      if (pts.length) seriesList.push({ label: (lbl || 'Curve').trim(), color: palette[idx % palette.length], pts });
    });
  } else if (mode === 'freehand') {
    const palette = ['#2563eb', '#dc2626', '#059669', '#7c3aed'];
    uiState.freehandSeries.forEach((sObj, idx) => {
      if (sObj.pts && sObj.pts.length > 0) {
        seriesList.push({ label: sObj.name || `Curve ${idx + 1}`, color: palette[idx % palette.length], pts: sObj.pts });
      }
    });
  }

  // Compute bounds (Supports full negative quadrants or subtle negative axis extensions)
  let minX = fullNegAxes ? -100 : 0;
  let maxX = 100;
  let minY = fullNegAxes ? -100 : 0;
  let maxY = 100;

  if (mode === 'equation' || mode === 'points') {
    const allPts = seriesList.flatMap(s => s.pts);
    if (allPts.length) {
      const dataMinX = Math.min(...allPts.map(p => p[0]));
      const dataMaxX = Math.max(...allPts.map(p => p[0]));
      const dataMinY = Math.min(...allPts.map(p => p[1]));
      const dataMaxY = Math.max(...allPts.map(p => p[1]));

      minX = fullNegAxes ? Math.min(-10, dataMinX) : Math.min(0, dataMinX);
      maxX = Math.max(10, dataMaxX);
      minY = fullNegAxes ? Math.min(-10, dataMinY) : Math.min(0, dataMinY);
      maxY = Math.max(10, dataMaxY);
    }
  }

  const mapX = (x) => padL + ((x - minX) / (maxX - minX || 1)) * plotW;
  const mapY = (y) => padT + plotH - ((y - minY) / (maxY - minY || 1)) * plotH;

  // Origin coordinates (x=0, y=0)
  const originX = Math.min(padL + plotW, Math.max(padL, mapX(0)));
  const originY = Math.min(padT + plotH, Math.max(padT, mapY(0)));

  // Small negative overhang beyond origin even in positive mode (not a closed L-corner!)
  const negStub = fullNegAxes ? 0 : 18;

  let inner = `<rect width="${W}" height="${H}" fill="#ffffff" />`;
  inner += `<text x="${W / 2}" y="24" text-anchor="middle" font-family="Inter, sans-serif" font-size="15" font-weight="700" fill="#0f172a">${escapeHTML(title)}</text>`;

  // Grid lines
  if (showGrid) {
    for (let i = 0; i <= 5; i++) {
      const gx = padL + (i / 5) * plotW;
      const gy = padT + (i / 5) * plotH;
      inner += `<line x1="${gx}" y1="${padT}" x2="${gx}" y2="${padT + plotH}" stroke="#e2e8f0" stroke-width="1" />`;
      inner += `<line x1="${padL}" y1="${gy}" x2="${padL + plotW}" y2="${gy}" stroke="#e2e8f0" stroke-width="1" />`;
    }
  }

  // Y-Axis (extends downward below X-axis to indicate -Y direction)
  const yBottom = Math.min(H - 22, originY + (fullNegAxes ? (padT + plotH - originY) : negStub));
  inner += `<line x1="${originX}" y1="${padT}" x2="${originX}" y2="${yBottom}" stroke="#0f172a" stroke-width="2" />`;
  inner += `<polygon points="${originX},${padT - 6} ${originX - 4},${padT + 3} ${originX + 4},${padT + 3}" fill="#0f172a" />`;
  if (fullNegAxes) {
    inner += `<polygon points="${originX},${yBottom + 6} ${originX - 4},${yBottom - 3} ${originX + 4},${yBottom - 3}" fill="#0f172a" />`;
    inner += `<text x="${originX - 18}" y="${yBottom + 2}" font-family="Inter, sans-serif" font-size="10" font-weight="600" fill="#64748b">−Y</text>`;
  }

  // X-Axis (extends leftward past Y-axis to indicate -X direction)
  const xLeft = Math.max(24, originX - (fullNegAxes ? (originX - padL) : negStub));
  inner += `<line x1="${xLeft}" y1="${originY}" x2="${padL + plotW}" y2="${originY}" stroke="#0f172a" stroke-width="2" />`;
  inner += `<polygon points="${padL + plotW + 6},${originY} ${padL + plotW - 3},${originY - 4} ${padL + plotW - 3},${originY + 4}" fill="#0f172a" />`;
  if (fullNegAxes) {
    inner += `<polygon points="${xLeft - 6},${originY} ${xLeft + 3},${originY - 4} ${xLeft + 3},${originY + 4}" fill="#0f172a" />`;
    inner += `<text x="${xLeft - 2}" y="${originY - 7}" font-family="Inter, sans-serif" font-size="10" font-weight="600" fill="#64748b">−X</text>`;
  }

  // Axis Labels & Origin 0
  inner += `<text x="18" y="${padT + plotH / 2}" transform="rotate(-90, 18, ${padT + plotH / 2})" text-anchor="middle" font-family="Inter, sans-serif" font-size="12" font-weight="600" fill="#334155">${escapeHTML(yLabel)}</text>`;
  inner += `<text x="${padL + plotW / 2}" y="${H - 12}" text-anchor="middle" font-family="Inter, sans-serif" font-size="12" font-weight="600" fill="#334155">${escapeHTML(xLabel)}</text>`;
  inner += `<text x="${originX - 13}" y="${originY + 14}" font-family="Inter, sans-serif" font-size="11" fill="#475569">0</text>`;

  // Curves + Labels
  seriesList.forEach(s => {
    const mapped = s.pts.map(p => [mapX(p[0]), mapY(p[1])]);
    if (mapped.length === 1) {
      inner += `<circle cx="${mapped[0][0]}" cy="${mapped[0][1]}" r="4" fill="${s.color}" />`;
      inner += `<text x="${Math.min(W - 65, mapped[0][0] + 7)}" y="${mapped[0][1] - 4}" font-family="Inter, sans-serif" font-size="11" font-weight="700" fill="${s.color}">${escapeHTML(s.label)}</text>`;
    } else if (mapped.length > 1) {
      const d = buildSmoothSVGPath(mapped);
      inner += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.8" stroke-linecap="round" />`;
      const last = mapped[mapped.length - 1];
      inner += `<text x="${Math.min(W - 68, last[0] + 6)}" y="${last[1] - 4}" font-family="Inter, sans-serif" font-size="11" font-weight="700" fill="${s.color}">${escapeHTML(s.label)}</text>`;
    }
  });

  // Equilibrium Dotted Projection Lines
  if (showEq && eqPoint) {
    const ex = mapX(eqPoint.x);
    const ey = mapY(eqPoint.y);
    inner += `<line x1="${originX}" y1="${ey}" x2="${ex}" y2="${ey}" stroke="#475569" stroke-width="1.5" stroke-dasharray="5,4" />`;
    inner += `<line x1="${ex}" y1="${ey}" x2="${ex}" y2="${originY}" stroke="#475569" stroke-width="1.5" stroke-dasharray="5,4" />`;
    inner += `<circle cx="${ex}" cy="${ey}" r="4.5" fill="#0f172a" />`;
    inner += `<text x="${ex + 7}" y="${ey - 7}" font-family="Inter, sans-serif" font-size="12" font-weight="700" fill="#0f172a">E</text>`;
    inner += `<text x="${originX - 24}" y="${ey + 4}" font-family="Inter, sans-serif" font-size="11" font-weight="600" fill="#0f172a">${eqPoint.yLabel}</text>`;
    inner += `<text x="${ex - 6}" y="${originY + 15}" font-family="Inter, sans-serif" font-size="11" font-weight="600" fill="#0f172a">${eqPoint.xLabel}</text>`;
  }

  // Optional Formula Answer Box inside SVG
  if (mode === 'equation' && showFormulaAns && formulaSummaryLines.length) {
    const boxH = 14 + formulaSummaryLines.length * 15;
    inner += `<rect x="${padL + 10}" y="${padT + 8}" width="265" height="${boxH}" rx="6" fill="rgba(248,250,252,0.92)" stroke="#cbd5e1" />`;
    formulaSummaryLines.forEach((line, idx) => {
      inner += `<text x="${padL + 18}" y="${padT + 23 + idx * 15}" font-family="JetBrains Mono, monospace" font-size="10.5" fill="#0f172a">${escapeHTML(line)}</text>`;
    });
  }

  svg.innerHTML = inner;

  // Freehand click listener
  svg.onclick = (e) => {
    if (document.getElementById('graph-mode-select').value !== 'freehand') return;
    const rect = svg.getBoundingClientRect();
    const clickX = ((e.clientX - rect.left) / rect.width) * W;
    const clickY = ((e.clientY - rect.top) / rect.height) * H;
    const normX = minX + ((clickX - padL) / plotW) * (maxX - minX);
    const normY = minY + ((padT + plotH - clickY) / plotH) * (maxY - minY);
    uiState.freehandSeries[uiState.activeFreehandIdx].pts.push([normX, normY]);
    renderGraphPreview();
  };
}

function roundNum(n) {
  return Math.round(n * 100) / 100;
}

function buildSmoothSVGPath(pts) {
  if (pts.length < 2) return '';
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i === 0 ? i : i - 1];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2 < pts.length ? i + 2 : i + 1];
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

function evalMathExpr(expr, x) {
  try {
    const clean = expr.replace(/\^/g, '**').replace(/(\d)(x)/gi, '$1*$2');
    return Function('x', `with (Math) { return (${clean}); }`)(x);
  } catch {
    return NaN;
  }
}

function updateActiveFreehandName(newName) {
  const cur = uiState.freehandSeries[uiState.activeFreehandIdx];
  if (cur) {
    cur.name = newName;
    renderGraphPreview();
  }
}

function startNewFreehandSeries() {
  const nextNum = uiState.freehandSeries.length + 1;
  const defaultName = `Curve ${nextNum}`;
  uiState.freehandSeries.push({ name: defaultName, pts: [] });
  uiState.activeFreehandIdx = uiState.freehandSeries.length - 1;
  document.getElementById('freehand-curve-name').value = defaultName;
}

function clearFreehandPoints() {
  uiState.freehandSeries = [{ name: 'Curve 1', pts: [] }];
  uiState.activeFreehandIdx = 0;
  document.getElementById('freehand-curve-name').value = 'Curve 1';
  renderGraphPreview();
}

function insertGraphIntoNote() {
  const svgClone = document.getElementById('graph-svg-canvas').outerHTML;
  const html = `<div class="embedded-figure-card" contenteditable="false">${svgClone}</div><p><br></p>`;
  closeGraphModal();
  execEditorCmd('insertHTML', html);
}

// ============================================================================
// TREE DIAGRAM BUILDER (CLEAN, NO EMOJIS, NO PRE-FILLED CLUTTER)
// ============================================================================
function openTreeModal() {
  document.getElementById('tree-modal').classList.remove('hidden');
  document.getElementById('tree-text-input').value = '';
  document.getElementById('tree-preview-box').innerHTML = '';
}

function closeTreeModal() {
  document.getElementById('tree-modal').classList.add('hidden');
}

function buildTreeHTMLFromText(rawText) {
  const lines = rawText.split('\n').filter(l => l.trim().length > 0);
  if (!lines.length) return '';

  const root = { label: lines[0].trim(), children: [] };
  const stack = [{ indent: -1, node: root }];

  lines.slice(1).forEach(line => {
    const indent = line.search(/\S/);
    const node = { label: line.trim(), children: [] };
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  });

  function renderNode(n) {
    let h = `<li class="tree-node-item"><span class="tree-badge">${escapeHTML(n.label)}</span>`;
    if (n.children.length) {
      h += `<ul class="tree-node-list">${n.children.map(renderNode).join('')}</ul>`;
    }
    h += `</li>`;
    return h;
  }

  return `<div class="tree-diagram-card" contenteditable="false"><div style="font-weight:700;margin-bottom:8px;">${escapeHTML(root.label)}</div><ul class="tree-node-list">${root.children.map(renderNode).join('')}</ul></div>`;
}

function renderTreePreview() {
  const txt = document.getElementById('tree-text-input').value;
  document.getElementById('tree-preview-box').innerHTML = buildTreeHTMLFromText(txt);
}

function insertTreeIntoNote() {
  const txt = document.getElementById('tree-text-input').value;
  const treeHtml = buildTreeHTMLFromText(txt);
  if (!treeHtml) return closeTreeModal();
  closeTreeModal();
  execEditorCmd('insertHTML', treeHtml + '<p><br></p>');
}

// ============================================================================
// OUTLINE, PDF PRINT, EXPORT/IMPORT & MODALS
// ============================================================================
function updateWordStats() {
  const text = document.getElementById('note-content-editor').innerText.trim();
  const words = text ? text.split(/\s+/).length : 0;
  document.getElementById('stat-words').textContent = `${words} words`;
  document.getElementById('stat-chars').textContent = `${text.length} chars`;
}

function updateDocumentOutline() {
  const editor = document.getElementById('note-content-editor');
  const list = document.getElementById('outline-list');
  const headings = editor.querySelectorAll('h1, h2, h3');
  list.innerHTML = '';

  if (!headings.length) {
    list.innerHTML = '<div style="font-size:0.76rem;color:var(--text-muted);">No headings yet.</div>';
    return;
  }
  headings.forEach(h => {
    const btn = document.createElement('button');
    btn.className = 'outline-item';
    const indent = h.tagName === 'H1' ? 0 : h.tagName === 'H2' ? 12 : 22;
    btn.style.paddingLeft = `${8 + indent}px`;
    btn.textContent = h.innerText || '(Heading)';
    btn.onclick = () => h.scrollIntoView({ behavior: 'smooth', block: 'center' });
    list.appendChild(btn);
  });
}

function toggleToolbarCollapse() {
  const tb = document.getElementById('formatting-toolbar');
  const icon = document.getElementById('toolbar-chevron');
  tb.classList.toggle('collapsed');
  icon.setAttribute('data-lucide', tb.classList.contains('collapsed') ? 'chevrons-down' : 'chevrons-up');
  if (window.lucide) lucide.createIcons();
}

function toggleFocusMode() {
  document.getElementById('app-shell').classList.toggle('focus-mode');
}

function toggleInspector() {
  document.getElementById('inspector-drawer').classList.toggle('hidden');
}

function exportPDF() {
  window.print();
}

function exportUserBackup() {
  const payload = {
    version: 1,
    updatedAt: Date.now(),
    folders: userData.folders,
    notes: userData.notes,
    pdfs: pdfBlobsStore
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `LexiVault_Hanu_Backup.json`;
  a.click();
}

function importUserBackup(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const data = JSON.parse(e.target.result);
      if (Array.isArray(data.folders) && Array.isArray(data.notes)) {
        userData.folders = data.folders;
        userData.notes = data.notes;
        pdfBlobsStore = data.pdfs || {};
        await persistUserWorkspace(true);
        renderFolderTree();
        populateFolderSelect();
        selectSmartView('all');
        if (userData.notes[0]) selectNote(userData.notes[0].id, false);
        alert('Notes and folders restored successfully!');
      } else {
        alert('Invalid backup file structure.');
      }
    } catch {
      alert('Invalid JSON backup file.');
    }
  };
  reader.readAsText(file);
  event.target.value = '';
}

function openConfirmModal(title, msg, onConfirm) {
  document.getElementById('confirm-modal-title').textContent = title;
  document.getElementById('confirm-modal-msg').textContent = msg;
  const yesBtn = document.getElementById('confirm-modal-yes');
  yesBtn.onclick = async () => {
    closeConfirmModal();
    await onConfirm();
  };
  document.getElementById('confirm-modal').classList.remove('hidden');
}

function closeConfirmModal() {
  document.getElementById('confirm-modal').classList.add('hidden');
}

function setStudioTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem(THEME_KEY, t);
}

function applySavedTheme() {
  document.documentElement.setAttribute('data-theme', localStorage.getItem(THEME_KEY) || 'obsidian');
}

function toggleLeftSidebar() {
  document.getElementById('left-sidebar').classList.add('open');
  document.getElementById('mobile-backdrop').classList.add('open');
}

function closeMobileDrawers() {
  document.getElementById('left-sidebar').classList.remove('open');
  document.getElementById('mobile-backdrop').classList.remove('open');
}

function backToNoteList() {
  document.getElementById('editor-pane').classList.remove('mobile-active');
}

function stripHTML(html) {
  const tmp = document.createElement('div');
  tmp.innerHTML = html || '';
  return tmp.textContent || tmp.innerText || '';
}

function escapeHTML(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
