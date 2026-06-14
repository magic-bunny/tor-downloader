const tasksEl = document.querySelector('#tasks');
const template = document.querySelector('#taskTemplate');
const messageEl = document.querySelector('#message');
const messageText = document.querySelector('#messageText');
const messageClose = document.querySelector('#messageClose');
const searchBtn = document.querySelector('#searchBtn');
const searchForm = document.querySelector('#searchForm');
const searchInput = document.querySelector('#searchInput');
const menuBtn = document.querySelector('#menuBtn');
const settingsModal = document.querySelector('#settingsModal');
const settingsGrid = document.querySelector('#settingsGrid');
const closeSettingsModalBtn = document.querySelector('#closeSettingsModal');
const closeSettingsDoneBtn = document.querySelector('#closeSettingsDone');
const taskContextMenu = document.querySelector('#taskContextMenu');
const addLinksBtn = document.querySelector('#addLinksBtn');
const addModal = document.querySelector('#addModal');
const addLinksForm = document.querySelector('#addLinksForm');
const linksInput = document.querySelector('#linksInput');
const cookieInput = document.querySelector('#cookieInput');
const refererInput = document.querySelector('#refererInput');
const closeAddModalBtn = document.querySelector('#closeAddModal');
const cancelAddModalBtn = document.querySelector('#cancelAddModal');
const downloadLinksBtn = document.querySelector('#downloadLinksBtn');
const modalMessage = document.querySelector('#modalMessage');
const snailBtn = document.querySelector('#snailBtn');
const tabButtons = [...document.querySelectorAll('.tab[data-filter]')];
const allCount = document.querySelector('#allCount');
const activeCount = document.querySelector('#activeCount');
const completedCount = document.querySelector('#completedCount');
const videoCount = document.querySelector('#videoCount');
const musicCount = document.querySelector('#musicCount');
const downSpeed = document.querySelector('#downSpeed');
const upSpeed = document.querySelector('#upSpeed');
const downChartPath = document.querySelector('#downChart path');
const upChartPath = document.querySelector('#upChart path');

let tasks = [];
let currentFilter = 'all';
let searchQuery = '';
const taskNodes = new Map();
const pendingActions = new Set();
const SPEED_SAMPLE_LIMIT = 30;
const speedSamples = { down: [], up: [] };
let contextTaskId = null;

const statusText = {
  paused: 'Paused',
  checking: 'Checking',
  downloading: 'Downloading',
  retrying: 'Waiting to retry',
  completed: 'Completed',
  error: 'Error'
};

const iconTypes = {
  archive: ['7z', 'zip', 'rar', 'tar', 'gz', 'tgz', 'xz', 'bz2', 'lz', 'lzma'],
  video: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'm4v', 'wmv', 'flv'],
  audio: ['mp3', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'wav'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic', 'avif'],
  spreadsheet: ['csv', 'xls', 'xlsx', 'ods', 'tsv'],
  code: ['html', 'css', 'js', 'mjs', 'json', 'xml', 'py', 'sh', 'rs', 'go', 'java', 'c', 'cpp', 'h'],
  app: ['apk', 'app', 'exe', 'msi', 'pkg'],
  disk: ['iso', 'dmg', 'img']
};

const iconLabels = {
  app: 'Application',
  archive: 'Archive',
  audio: 'Audio',
  code: 'Code file',
  disk: 'Disk image',
  document: 'Document',
  generic: 'File',
  image: 'Image',
  pdf: 'PDF',
  spreadsheet: 'Spreadsheet',
  video: 'Video'
};

function iconTypeFor(filename) {
  const ext = extensionOf(filename);
  if (ext === 'pdf') return 'pdf';
  if (['txt', 'md', 'rtf', 'doc', 'docx', 'odt', 'epub'].includes(ext)) return 'document';
  for (const [type, extensions] of Object.entries(iconTypes)) {
    if (extensions.includes(ext)) return type;
  }
  return 'generic';
}

function showMessage(text) {
  messageText.textContent = text;
  messageEl.hidden = !text;
}

function showModalMessage(text) {
  modalMessage.textContent = text;
  modalMessage.hidden = !text;
}

function settingRow(label, value) {
  const row = document.createElement('label');
  const title = document.createElement('span');
  const input = document.createElement('input');
  title.textContent = label;
  input.value = value === null || value === undefined || value === '' ? 'Not set' : String(value);
  input.readOnly = true;
  row.append(title, input);
  return row;
}

function formatMs(value) {
  if (!Number.isFinite(value)) return 'Not set';
  return `${value} ms (${Math.round(value / 1000)} s)`;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function bytes(value) {
  if (!Number.isFinite(value) || value < 0) return 'Unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function percent(task) {
  if (!task.totalBytes) return 0;
  return Math.min(100, Math.max(0, task.downloadedBytes / task.totalBytes * 100));
}

function pushSpeedSample(type, value) {
  const samples = speedSamples[type];
  samples.push(Math.max(0, Number(value) || 0));
  while (samples.length > SPEED_SAMPLE_LIMIT) samples.shift();
}

function sparklinePath(samples) {
  const values = samples.length ? samples : [0];
  const max = Math.max(...values, 1);
  const width = 100;
  const height = 36;
  const pad = 4;
  const step = values.length > 1 ? width / (values.length - 1) : width;
  return values.map((value, index) => {
    const x = values.length > 1 ? index * step : width;
    const y = height - pad - (value / max) * (height - pad * 2);
    return `${index === 0 ? 'M' : 'L'}${x.toFixed(2)} ${y.toFixed(2)}`;
  }).join(' ');
}

function renderSpeedCharts() {
  downChartPath.setAttribute('d', sparklinePath(speedSamples.down));
  upChartPath.setAttribute('d', sparklinePath(speedSamples.up));
}

function setText(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

function setHidden(el, value) {
  if (el.hidden !== value) el.hidden = value;
}

function setDisabled(el, value) {
  if (el.disabled !== value) el.disabled = value;
}

function displayError(error) {
  return String(error || '');
}

function extensionOf(filename) {
  const match = /\.([^.]+)$/.exec(filename || '');
  return match ? match[1].toLowerCase() : '';
}

function categoryOf(task) {
  const ext = extensionOf(task.filename);
  if (['mp4', 'mkv', 'avi', 'mov', 'webm', 'm4v'].includes(ext)) return 'video';
  if (['mp3', 'flac', 'aac', 'm4a', 'ogg', 'wav'].includes(ext)) return 'music';
  return 'other';
}

function taskMatchesFilter(task) {
  if (currentFilter === 'active' && !['downloading', 'checking', 'retrying'].includes(task.status)) return false;
  if (currentFilter === 'completed' && task.status !== 'completed') return false;
  if ((currentFilter === 'video' || currentFilter === 'music') && categoryOf(task) !== currentFilter) return false;
  if (!searchQuery) return true;
  const haystack = `${task.filename || ''}\n${task.url || ''}`.toLowerCase();
  return haystack.includes(searchQuery.toLowerCase());
}

function actionKey(id, verb) {
  return `${id}:${verb}`;
}

function taskIsPending(task) {
  return ['start', 'pause', 'delete'].some((verb) => pendingActions.has(actionKey(task.id, verb)));
}

function taskById(id) {
  return tasks.find((task) => task.id === id) || null;
}

async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const input = document.createElement('textarea');
  input.value = text;
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  document.body.append(input);
  input.select();
  document.execCommand('copy');
  input.remove();
}

function hideTaskContextMenu() {
  taskContextMenu.hidden = true;
  contextTaskId = null;
}

function showTaskContextMenu(event, taskId) {
  event.preventDefault();
  contextTaskId = taskId;
  taskContextMenu.hidden = false;
  const rect = taskContextMenu.getBoundingClientRect();
  const padding = 8;
  const left = Math.min(event.clientX, window.innerWidth - rect.width - padding);
  const top = Math.min(event.clientY, window.innerHeight - rect.height - padding);
  taskContextMenu.style.left = `${Math.max(padding, left)}px`;
  taskContextMenu.style.top = `${Math.max(padding, top)}px`;
}

function extractUrls(text) {
  const urls = [];
  const seen = new Set();
  const matches = String(text || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const match of matches) {
    const url = match.replace(/[),.;!?]+$/g, '');
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

async function fillFromClipboard() {
  if (!navigator.clipboard || !navigator.clipboard.readText || linksInput.value.trim()) return;
  try {
    const text = await navigator.clipboard.readText();
    const urls = extractUrls(text);
    if (!urls.length) return;
    linksInput.value = urls.join('\n');
    showModalMessage(`Detected and filled ${urls.length} link(s) from the clipboard.`);
  } catch (_) {
    showModalMessage('The browser did not allow clipboard access. Paste links manually.');
  }
}

async function openAddModal() {
  addModal.hidden = false;
  showModalMessage('');
  linksInput.focus();
  await fillFromClipboard();
}

function closeAddModal() {
  addModal.hidden = true;
  showModalMessage('');
}

async function openSettingsModal() {
  settingsModal.hidden = false;
  settingsGrid.replaceChildren(settingRow('Loading', '...'));
  try {
    const config = await api('/api/config');
    settingsGrid.replaceChildren(
      settingRow('Host', config.host),
      settingRow('Port', config.port),
      settingRow('Download directory', config.downloadDir),
      settingRow('Tor SOCKS proxy', config.torProxy),
      settingRow('Tor control', config.torControl),
      settingRow('Onion URL', config.onionUrl),
      settingRow('Onion error', config.onionError),
      settingRow('Max workers', config.maxWorkers),
      settingRow('Min segment size', bytes(config.minSegmentSize)),
      settingRow('SOCKS timeout', formatMs(config.socksTimeoutMs)),
      settingRow('Request timeout', formatMs(config.requestTimeoutMs)),
      settingRow('Auto retry max', config.autoRetryMax),
      settingRow('Auto retry base delay', formatMs(config.autoRetryBaseMs)),
      settingRow('Auto retry max delay', formatMs(config.autoRetryMaxDelayMs)),
      settingRow('iMessage notifications', config.iMessageEnabled ? 'Enabled' : 'Disabled')
    );
  } catch (error) {
    settingsGrid.replaceChildren(settingRow('Error', error.message));
  }
}

function closeSettingsModal() {
  settingsModal.hidden = true;
}

function showSearchInput() {
  searchForm.hidden = false;
  searchInput.value = searchQuery;
  searchInput.focus();
  searchInput.select();
}

function hideSearchInput() {
  searchForm.hidden = true;
}

function completeSearch() {
  searchQuery = searchInput.value.trim();
  showMessage(searchQuery ? `Search: ${searchQuery}` : 'Search cleared.');
  hideSearchInput();
  render();
}

function createTaskNode(task) {
  const node = template.content.firstElementChild.cloneNode(true);
  node.dataset.taskId = task.id;
  node.refs = {
    title: node.querySelector('h3'),
    url: node.querySelector('.url'),
    fileIcon: node.querySelector('.file-icon'),
    meter: node.querySelector('.meter span'),
    stats: node.querySelector('.stats'),
    error: node.querySelector('.error'),
    path: node.querySelector('.path'),
    start: node.querySelector('.start'),
    pause: node.querySelector('.pause'),
    del: node.querySelector('.delete')
  };
  node.refs.start.addEventListener('click', () => action(node.dataset.taskId, 'start'));
  node.refs.pause.addEventListener('click', () => action(node.dataset.taskId, 'pause'));
  node.refs.del.addEventListener('click', () => removeTask(node.dataset.taskId, node.dataset.filename || ''));
  node.addEventListener('contextmenu', (event) => showTaskContextMenu(event, node.dataset.taskId));
  return node;
}

function setLoading(button, loading, label) {
  button.classList.toggle('is-loading', loading);
  button.setAttribute('aria-busy', loading ? 'true' : 'false');
  if (!loading) setText(button, label);
}

function updateTaskNode(node, task) {
  const refs = node.refs;
  node.dataset.filename = task.filename;
  node.dataset.status = task.status;
  node.classList.toggle('is-loading', taskIsPending(task));

  setText(refs.title, task.filename);
  setText(refs.url, task.url);
  const iconType = iconTypeFor(task.filename);
  const iconPath = `/icons/file-${iconType}.svg`;
  if (refs.fileIcon.getAttribute('src') !== iconPath) refs.fileIcon.setAttribute('src', iconPath);
  refs.fileIcon.setAttribute('title', iconLabels[iconType] || iconLabels.generic);
  const width = `${percent(task)}%`;
  if (refs.meter.style.width !== width) refs.meter.style.width = width;

  const pct = percent(task);
  const total = task.totalBytes ? bytes(task.totalBytes) : 'Unknown size';
  const progress = task.totalBytes ? `${pct.toFixed(pct >= 10 ? 0 : 1)}%` : bytes(task.downloadedBytes);
  setText(refs.stats, task.status === 'completed' ? total : progress);

  const speed = task.status === 'downloading' ? `${bytes(task.speedBytes)}/s` : statusText[task.status] || task.status;
  const range = task.supportsRanges === false ? 'Single connection' : task.supportsRanges ? 'Range' : 'Checking';
  setHidden(refs.error, !task.error);
  setText(refs.error, displayError(task.error));
  setText(refs.path, task.status === 'completed' ? `Saved: ${task.finalPath}` : `${bytes(task.downloadedBytes)} / ${total} · ${speed} · ${range}`);

  const startLoading = pendingActions.has(actionKey(task.id, 'start'));
  const pauseLoading = pendingActions.has(actionKey(task.id, 'pause'));
  const deleteLoading = pendingActions.has(actionKey(task.id, 'delete'));
  setLoading(refs.start, startLoading, '▶');
  setLoading(refs.pause, pauseLoading, 'Ⅱ');
  setLoading(refs.del, deleteLoading, '×');

  setDisabled(refs.start, startLoading || pauseLoading || deleteLoading || task.status === 'downloading' || task.status === 'checking' || task.status === 'retrying' || task.status === 'completed');
  setDisabled(refs.pause, startLoading || pauseLoading || deleteLoading || !['downloading', 'checking', 'retrying'].includes(task.status));
  setDisabled(refs.del, startLoading || pauseLoading || deleteLoading || task.status === 'downloading' || task.status === 'checking');
}

function renderSummary() {
  const active = tasks.filter((task) => ['downloading', 'checking', 'retrying'].includes(task.status));
  const completed = tasks.filter((task) => task.status === 'completed');
  const video = tasks.filter((task) => categoryOf(task) === 'video');
  const music = tasks.filter((task) => categoryOf(task) === 'music');
  setText(allCount, `(${tasks.length})`);
  setText(activeCount, active.length ? `(${active.length})` : '');
  setText(completedCount, completed.length ? `(${completed.length})` : '');
  setText(videoCount, video.length ? `(${video.length})` : '');
  setText(musicCount, music.length ? `(${music.length})` : '');
  const totalDown = active.reduce((sum, task) => sum + (task.speedBytes || 0), 0);
  const totalUp = 0;
  pushSpeedSample('down', totalDown);
  pushSpeedSample('up', totalUp);
  renderSpeedCharts();
  setText(downSpeed, `${bytes(totalDown)}/s`);
  setText(upSpeed, `${bytes(totalUp)}/s`);
  searchBtn.classList.toggle('has-query', Boolean(searchQuery));
  for (const button of tabButtons) {
    button.classList.toggle('active', button.dataset.filter === currentFilter);
  }
}

function render() {
  renderSummary();
  const seen = new Set();
  const empty = tasksEl.querySelector('.empty');
  if (empty) empty.remove();

  const visibleTasks = tasks.filter(taskMatchesFilter);
  if (!visibleTasks.length) {
    taskNodes.clear();
    tasksEl.replaceChildren();
    const emptyNode = document.createElement('div');
    emptyNode.className = 'empty';
    emptyNode.textContent = tasks.length ? 'No matching tasks.' : 'No tasks yet. Add an HTTP/HTTPS or .onion download URL to start.';
    tasksEl.append(emptyNode);
    return;
  }

  const desiredNodes = [];
  for (const task of visibleTasks) {
    seen.add(task.id);
    let node = taskNodes.get(task.id);
    if (!node) {
      node = createTaskNode(task);
      taskNodes.set(task.id, node);
    }
    updateTaskNode(node, task);
    desiredNodes.push(node);
  }

  for (const [id, node] of taskNodes) {
    if (!seen.has(id)) {
      node.remove();
      taskNodes.delete(id);
    }
  }

  for (let index = 0; index < desiredNodes.length; index += 1) {
    const node = desiredNodes[index];
    if (tasksEl.children[index] !== node) {
      tasksEl.insertBefore(node, tasksEl.children[index] || null);
    }
  }
}

async function refresh(silent = false) {
  try {
    const data = await api('/api/tasks');
    tasks = data.tasks;
    render();
    if (!silent && !searchQuery) showMessage('');
  } catch (error) {
    showMessage(error.message);
  }
}

async function action(id, verb) {
  const key = actionKey(id, verb);
  pendingActions.add(key);
  render();
  try {
    showMessage('');
    await api(`/api/tasks/${id}/${verb}`, { method: 'POST', body: '{}' });
  } catch (error) {
    showMessage(error.message);
  } finally {
    pendingActions.delete(key);
    await refresh(true);
  }
}

async function removeTask(id, filename) {
  if (!confirm(`Delete this task and unfinished temporary file?\n${filename}`)) return;
  const key = actionKey(id, 'delete');
  pendingActions.add(key);
  render();
  try {
    await api(`/api/tasks/${id}`, { method: 'DELETE' });
  } catch (error) {
    showMessage(error.message);
  } finally {
    pendingActions.delete(key);
    await refresh(true);
  }
}

addLinksForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const urls = extractUrls(linksInput.value);
  if (!urls.length) {
    showModalMessage('No links starting with http:// or https:// were detected.');
    return;
  }
  setDisabled(downloadLinksBtn, true);
  try {
    showMessage('');
    showModalMessage(`Adding ${urls.length} task(s)...`);
    const failures = [];
    const cookie = cookieInput.value.trim();
    const referer = refererInput.value.trim();
    for (const url of urls) {
      try {
        const data = await api('/api/tasks', {
          method: 'POST',
          body: JSON.stringify({ url, cookie: cookie || undefined, referer: referer || undefined })
        });
        await api(`/api/tasks/${data.task.id}/start`, { method: 'POST', body: '{}' });
      } catch (error) {
        failures.push(`${url}\n${error.message}`);
      }
    }
    await refresh(true);
    if (failures.length) {
      showModalMessage(`${failures.length} link(s) failed to add:\n${failures.join('\n\n')}`);
      return;
    }
    linksInput.value = '';
    closeAddModal();
    showMessage(`Added and started ${urls.length} download task(s).`);
  } catch (error) {
    showModalMessage(error.message);
  } finally {
    setDisabled(downloadLinksBtn, false);
  }
});

addLinksBtn.addEventListener('click', openAddModal);
closeAddModalBtn.addEventListener('click', closeAddModal);
cancelAddModalBtn.addEventListener('click', closeAddModal);
menuBtn.addEventListener('click', openSettingsModal);
closeSettingsModalBtn.addEventListener('click', closeSettingsModal);
closeSettingsDoneBtn.addEventListener('click', closeSettingsModal);
messageClose.addEventListener('click', () => showMessage(''));

addModal.addEventListener('click', (event) => {
  if (event.target === addModal) closeAddModal();
});

settingsModal.addEventListener('click', (event) => {
  if (event.target === settingsModal) closeSettingsModal();
});

taskContextMenu.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || !contextTaskId) return;
  const task = taskById(contextTaskId);
  hideTaskContextMenu();
  if (!task) return;
  try {
    if (button.dataset.action === 'copy-link') {
      await copyText(task.url);
      showMessage('Link copied.');
      return;
    }
    if (button.dataset.action === 'open-page') {
      window.open(task.url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (button.dataset.action === 'reveal') {
      await api(`/api/tasks/${encodeURIComponent(task.id)}/reveal`, { method: 'POST', body: '{}' });
      return;
    }
  } catch (error) {
    showMessage(error.message);
  }
});

document.addEventListener('click', (event) => {
  if (!taskContextMenu.hidden && !taskContextMenu.contains(event.target)) hideTaskContextMenu();
});

document.addEventListener('scroll', hideTaskContextMenu, true);

linksInput.addEventListener('paste', (event) => {
  const text = event.clipboardData ? event.clipboardData.getData('text') : '';
  const urls = extractUrls(text);
  if (urls.length) {
    setTimeout(() => showModalMessage(`Detected ${urls.length} clipboard link(s).`), 0);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !taskContextMenu.hidden) hideTaskContextMenu();
  if (event.key === 'Escape' && !addModal.hidden) closeAddModal();
  if (event.key === 'Escape' && !settingsModal.hidden) closeSettingsModal();
  if (event.key === 'Escape' && addModal.hidden && settingsModal.hidden && !searchForm.hidden) {
    hideSearchInput();
    searchBtn.focus();
  }
});

searchBtn.addEventListener('click', () => {
  if (searchForm.hidden) {
    showSearchInput();
    return;
  }
  completeSearch();
});

searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  completeSearch();
});

searchInput.addEventListener('blur', () => {
  setTimeout(() => {
    if (document.activeElement !== searchBtn) hideSearchInput();
  }, 0);
});

snailBtn.addEventListener('click', () => {
  snailBtn.classList.toggle('is-on');
  showMessage(snailBtn.classList.contains('is-on') ? 'Slow mode is only a UI marker; bandwidth limiting is not implemented yet.' : 'Slow mode is off.');
});

for (const button of tabButtons) {
  button.addEventListener('click', () => {
    currentFilter = button.dataset.filter;
    render();
  });
}

refresh(true);
setInterval(() => refresh(true), 1200);
