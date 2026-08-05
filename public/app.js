'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  dropzone: $('dropzone'), file: $('file'), dropHint: $('dropHint'),
  fileCard: $('fileCard'), fileName: $('fileName'), fileSize: $('fileSize'), clearFile: $('clearFile'),
  presets: $('presets'), presetBlock: $('presetBlock'),
  stripUnused: $('stripUnused'), dropThumbnail: $('dropThumbnail'),
  go: $('go'), progress: $('progress'), barFill: $('barFill'), progressMsg: $('progressMsg'),
  result: $('result'), savingsPct: $('savingsPct'), sizeBefore: $('sizeBefore'), sizeAfter: $('sizeAfter'),
  download: $('download'), details: $('details'), warnings: $('warnings'), again: $('again'),
  error: $('error')
};

let selectedFile = null;
let preset = 'balanced';

function bytes(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function show(el, visible) { el.hidden = !visible; }

function fail(message) {
  els.error.textContent = message;
  show(els.error, true);
  show(els.progress, false);
  els.go.disabled = !selectedFile;
  els.go.textContent = 'Compress presentation';
}

/* ---------- presets ---------- */
fetch('/api/presets')
  .then((r) => r.json())
  .then((cfg) => {
    preset = cfg.default;
    els.dropHint.textContent =
      `Files up to ${cfg.maxUploadMb >= 1024 ? `${(cfg.maxUploadMb / 1024).toFixed(0)} GB` : `${cfg.maxUploadMb} MB`} · nothing is stored after you download`;

    els.presets.innerHTML = '';
    for (const p of cfg.presets) {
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
  })
  .catch(() => fail('Could not reach the server. Is it still running?'));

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
  els.progressMsg.textContent = 'Uploading…';

  const form = new FormData();
  form.append('preset', preset);
  form.append('stripUnused', String(els.stripUnused.checked));
  form.append('dropThumbnail', String(els.dropThumbnail.checked));
  form.append('file', selectedFile);

  // XHR rather than fetch: it reports upload progress, which matters a lot
  // when the file is a gigabyte.
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/compress');

  xhr.upload.addEventListener('progress', (e) => {
    if (!e.lengthComputable) return;
    const pct = Math.round((e.loaded / e.total) * 100);
    els.barFill.style.width = `${Math.max(2, pct * 0.25)}%`;
    els.progressMsg.textContent = `Uploading… ${pct}%`;
  });

  xhr.addEventListener('load', () => {
    let data;
    try { data = JSON.parse(xhr.responseText); } catch { data = null; }
    if (xhr.status !== 202 || !data || !data.id) {
      return fail((data && data.error) || `Upload failed (HTTP ${xhr.status}).`);
    }
    poll(data.id);
  });

  xhr.addEventListener('error', () => fail('Upload failed — the connection dropped.'));
  xhr.send(form);
});

function poll(id) {
  els.progressMsg.textContent = 'Analysing presentation…';

  const tick = async () => {
    let data;
    try {
      const res = await fetch(`/api/status/${id}`);
      data = await res.json();
    } catch {
      return fail('Lost contact with the server.');
    }

    if (data.error) return fail(data.error);

    // Server-side work occupies the last 75% of the bar; upload had the first 25%.
    els.barFill.style.width = `${25 + (data.pct || 0) * 0.75}%`;
    if (data.message) els.progressMsg.textContent = data.message;

    if (data.status === 'done') return finish(id, data);
    setTimeout(tick, 500);
  };

  tick();
}

function finish(id, data) {
  const r = data.report;
  const saved = r.originalSize - r.compressedSize;
  const pct = r.originalSize ? Math.max(0, Math.round((saved / r.originalSize) * 100)) : 0;

  els.savingsPct.textContent = `${pct}%`;
  els.sizeBefore.textContent = bytes(r.originalSize);
  els.sizeAfter.textContent = bytes(r.compressedSize);
  els.download.href = `/api/download/${id}`;
  els.download.setAttribute('download', data.filename || 'compressed.pptx');

  const rows = [];
  if (r.images.count) {
    rows.push([
      `Images optimised (${r.images.changed} of ${r.images.count})`,
      `${bytes(r.images.before)} → ${bytes(r.images.after)}`
    ]);
  }
  if (r.video.count) {
    rows.push([
      `Audio & video (${r.video.changed} of ${r.video.count} re-encoded)`,
      `${bytes(r.video.before)} → ${bytes(r.video.after)}`
    ]);
  }
  if (r.duplicatesRemoved) {
    rows.push([`Duplicate media merged (${r.duplicatesRemoved})`, `−${bytes(r.duplicateBytes)}`]);
  }
  if (r.unusedRemoved) {
    rows.push([`Orphaned media removed (${r.unusedRemoved})`, `−${bytes(r.unusedBytes)}`]);
  }
  rows.push(['Total saved', bytes(saved)]);

  els.details.innerHTML = rows
    .map(([k, v]) => `<li><span>${k}</span><span>${v}</span></li>`)
    .join('');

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
