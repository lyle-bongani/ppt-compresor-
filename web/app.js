import { PRESETS, DEFAULT_PRESET } from './lib/presets.js';

const $ = (id) => document.getElementById(id);
const els = {
  dropzone: $('dropzone'), file: $('file'),
  fileCard: $('fileCard'), fileName: $('fileName'), fileSize: $('fileSize'), clearFile: $('clearFile'),
  presets: $('presets'), presetBlock: $('presetBlock'),
  stripUnused: $('stripUnused'), dropThumbnail: $('dropThumbnail'),
  go: $('go'), progress: $('progress'), barFill: $('barFill'), progressMsg: $('progressMsg'),
  result: $('result'), savingsPct: $('savingsPct'), sizeBefore: $('sizeBefore'), sizeAfter: $('sizeAfter'),
  download: $('download'), details: $('details'), warnings: $('warnings'), again: $('again'),
  error: $('error')
};

let selectedFile = null;
let preset = DEFAULT_PRESET;
let worker = null;
let downloadUrl = null;

function bytes(n) {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const show = (el, visible) => { el.hidden = !visible; };

function fail(message) {
  els.error.textContent = message;
  show(els.error, true);
  show(els.progress, false);
  els.go.disabled = !selectedFile;
  els.go.textContent = 'Compress presentation';
}

/* ---------- presets ---------- */
for (const p of Object.values(PRESETS)) {
  const label = document.createElement('label');
  label.className = 'preset' + (p.id === preset ? ' sel' : '');
  label.innerHTML = `
    <input type="radio" name="preset" value="${p.id}" ${p.id === preset ? 'checked' : ''} />
    <span>
      <span class="preset-name">${p.label}<span class="tag">${p.expect}</span></span>
      <span class="preset-blurb">${p.blurb}</span>
    </span>`;
  label.querySelector('input').addEventListener('change', () => {
    preset = p.id;
    for (const el of els.presets.querySelectorAll('.preset')) el.classList.remove('sel');
    label.classList.add('sel');
  });
  els.presets.appendChild(label);
}

/* ---------- file selection ---------- */
function pick(file) {
  if (!file) return;
  if (!/\.pptx$/i.test(file.name)) {
    fail('Only .pptx files are supported. Open a legacy .ppt in PowerPoint and use “Save As” → .pptx first.');
    return;
  }
  selectedFile = file;
  els.fileName.textContent = file.name;
  els.fileSize.textContent = bytes(file.size);
  show(els.error, false);
  show(els.dropzone, false);
  show(els.fileCard, true);
  show(els.result, false);
  els.go.disabled = false;
}

els.dropzone.addEventListener('click', () => els.file.click());
els.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.file.click(); }
});
els.file.addEventListener('change', () => pick(els.file.files[0]));

for (const type of ['dragenter', 'dragover']) {
  els.dropzone.addEventListener(type, (e) => { e.preventDefault(); els.dropzone.classList.add('over'); });
}
for (const type of ['dragleave', 'drop']) {
  els.dropzone.addEventListener(type, (e) => { e.preventDefault(); els.dropzone.classList.remove('over'); });
}
els.dropzone.addEventListener('drop', (e) => pick(e.dataTransfer.files[0]));
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

els.clearFile.addEventListener('click', reset);
els.again.addEventListener('click', reset);

function reset() {
  selectedFile = null;
  els.file.value = '';
  els.go.disabled = true;
  els.go.textContent = 'Compress presentation';
  els.barFill.style.width = '0%';
  if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = null; }
  show(els.fileCard, false);
  show(els.dropzone, true);
  show(els.result, false);
  show(els.progress, false);
  show(els.error, false);
  show(els.presetBlock, true);
  show(els.go, true);
}

/* ---------- run ---------- */
els.go.addEventListener('click', () => {
  if (!selectedFile) return;

  show(els.error, false);
  show(els.result, false);
  show(els.progress, true);
  els.go.disabled = true;
  els.go.textContent = 'Working…';
  els.barFill.style.width = '2%';
  els.progressMsg.textContent = 'Starting…';

  if (worker) worker.terminate();
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

  worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'progress') {
      els.barFill.style.width = `${Math.max(2, msg.pct)}%`;
      els.progressMsg.textContent = msg.message;
    } else if (msg.type === 'done') {
      finish(msg.blob, msg.report);
      worker.terminate();
      worker = null;
    } else if (msg.type === 'error') {
      fail(msg.message);
      worker.terminate();
      worker = null;
    }
  };

  worker.onerror = (e) => {
    fail(`Something went wrong while compressing: ${e.message || 'unknown error'}`);
  };

  worker.postMessage({
    file: selectedFile,
    preset,
    options: {
      stripUnused: els.stripUnused.checked,
      dropThumbnail: els.dropThumbnail.checked
    }
  });
});

function finish(blob, r) {
  const saved = r.originalSize - r.compressedSize;
  const pct = r.originalSize ? Math.max(0, Math.round((saved / r.originalSize) * 100)) : 0;

  els.savingsPct.textContent = `${pct}%`;
  els.sizeBefore.textContent = bytes(r.originalSize);
  els.sizeAfter.textContent = bytes(r.compressedSize);

  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = URL.createObjectURL(blob);
  els.download.href = downloadUrl;
  els.download.setAttribute('download', selectedFile.name.replace(/\.pptx$/i, '') + ' (compressed).pptx');

  const rows = [];
  if (r.images.count) {
    rows.push([`Images optimised (${r.images.changed} of ${r.images.count})`,
      `${bytes(r.images.before)} → ${bytes(r.images.after)}`]);
  }
  if (r.video.count) rows.push([`Audio & video passed through (${r.video.count})`, bytes(r.video.before)]);
  if (r.duplicatesRemoved) rows.push([`Duplicate media merged (${r.duplicatesRemoved})`, `−${bytes(r.duplicateBytes)}`]);
  if (r.unusedRemoved) rows.push([`Orphaned media removed (${r.unusedRemoved})`, `−${bytes(r.unusedBytes)}`]);
  rows.push(['Total saved', bytes(saved)]);

  els.details.innerHTML = rows.map(([k, v]) => `<li><span>${k}</span><span>${v}</span></li>`).join('');

  if (r.warnings && r.warnings.length) {
    els.warnings.innerHTML = r.warnings.map((w) => `<p>${w}</p>`).join('');
    show(els.warnings, true);
  } else {
    show(els.warnings, false);
  }

  show(els.progress, false);
  show(els.presetBlock, false);
  show(els.go, false);
  show(els.result, true);
  els.result.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
