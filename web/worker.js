import { Unzip, UnzipInflate, Zip, ZipDeflate, ZipPassThrough } from './vendor/fflate.js';
import * as ooxml from './lib/ooxml.js';
import { readSlideSize, planDisplaySizes } from './lib/analyze.js';
import { recodeImage, canDecode, VECTOR } from './lib/imaging.js';
import { PRESETS, DEFAULT_PRESET } from './lib/presets.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const isMedia = (n) => n.startsWith('ppt/media/');
const IMAGE_RE = /\.(png|jpe?g|gif|bmp|webp|tiff?|emf|wmf)$/i;
const AV_RE = /\.(mp4|m4v|mov|avi|wmv|mkv|mp3|m4a|aac|wav|wma)$/i;

/** Deflate buys nothing on these, so they are stored instead. PNG is
 *  deliberately absent: a PNG saved elsewhere at a low compression level can
 *  still deflate substantially. */
const INCOMPRESSIBLE = new Set(['jpg', 'jpeg', 'webp', 'mp4', 'm4v', 'mov', 'mkv',
  'mp3', 'm4a', 'aac', 'wmv', 'avi', 'zip', 'docx', 'xlsx', 'pptx']);

const post = (msg) => self.postMessage(msg);
const progress = (pct, message) => post({ type: 'progress', pct: Math.round(pct), message });

/* ------------------------------------------------------------------ read */

/**
 * Stream the .pptx in rather than buffering the whole thing.
 *
 * Media parts are kept as Blobs so the browser can page them out to disk
 * instead of pinning a gigabyte of image data in RAM; XML parts stay as bytes
 * because we need to read and rewrite them as text.
 */
function readPackage(file) {
  return new Promise((resolve, reject) => {
    const parts = new Map();
    const order = [];
    let pending = 0;
    let ended = false;

    const finish = () => { if (ended && pending === 0) resolve({ parts, order }); };

    const unzip = new Unzip();
    unzip.register(UnzipInflate);

    unzip.onfile = (entry) => {
      if (entry.name.endsWith('/')) { entry.ondata = () => {}; entry.start(); return; }
      order.push(entry.name);
      pending += 1;
      const chunks = [];
      entry.ondata = (err, chunk, final) => {
        if (err) return reject(err);
        // fflate may hand back a view into a buffer it reuses, so copy.
        if (chunk && chunk.length) chunks.push(chunk.slice());
        if (final) {
          parts.set(entry.name, isMedia(entry.name)
            ? { blob: new Blob(chunks) }
            : { bytes: concat(chunks) });
          pending -= 1;
          finish();
        }
      };
      entry.start();
    };

    (async () => {
      const reader = file.stream().getReader();
      let read = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        read += value.length;
        unzip.push(value, false);
        progress((read / file.size) * 12, 'Reading presentation…');
      }
      unzip.push(new Uint8Array(0), true);
      ended = true;
      finish();
    })().catch(reject);
  });
}

function concat(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/* ----------------------------------------------------------------- write */

function writePackage(parts, names) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const zip = new Zip((err, chunk, final) => {
      if (err) return reject(err);
      if (chunk && chunk.length) chunks.push(chunk.slice());
      if (final) {
        resolve(new Blob(chunks, {
          type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        }));
      }
    });

    (async () => {
      // [Content_Types].xml must be the first entry for a valid OOXML package.
      const ordered = [...names].sort((a, b) => {
        if (a === '[Content_Types].xml') return -1;
        if (b === '[Content_Types].xml') return 1;
        return 0;
      });

      let done = 0;
      for (const name of ordered) {
        const part = parts.get(name);
        if (!part) continue;
        const store = INCOMPRESSIBLE.has(ooxml.extOf(name));
        const entry = store ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 9 });
        zip.add(entry);
        const bytes = part.bytes || new Uint8Array(await part.blob.arrayBuffer());
        entry.push(bytes, true);
        done += 1;
        progress(88 + (done / ordered.length) * 11, 'Rebuilding the .pptx package…');
      }
      zip.end();
    })().catch(reject);
  });
}

/* -------------------------------------------------------------- pipeline */

async function sha256(blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function uniqueName(desired, taken) {
  if (!taken.has(desired)) return desired;
  const dot = desired.lastIndexOf('.');
  const stem = desired.slice(0, dot);
  const ext = desired.slice(dot);
  for (let i = 2; ; i += 1) {
    const candidate = `${stem}_c${i}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

async function run(file, presetId, options) {
  const preset = PRESETS[presetId] || PRESETS[DEFAULT_PRESET];
  const stripUnused = options.stripUnused !== false;
  const dropThumbnail = options.dropThumbnail !== false;

  const report = {
    preset: preset.id,
    originalSize: file.size,
    compressedSize: 0,
    images: { count: 0, changed: 0, before: 0, after: 0 },
    video: { count: 0, before: 0 },
    duplicatesRemoved: 0, duplicateBytes: 0,
    unusedRemoved: 0, unusedBytes: 0,
    warnings: []
  };

  const { parts, order } = await readPackage(file);

  const getText = (name) => {
    const part = parts.get(name);
    if (!part) return null;
    if (part.text !== undefined) return part.text;
    if (!part.bytes) return null;
    part.text = decoder.decode(part.bytes);
    return part.text;
  };
  const setText = (name, text) => parts.set(name, { bytes: encoder.encode(text), text });

  if (!parts.has('ppt/presentation.xml')) {
    throw new Error('That does not look like a PowerPoint file — there is no ppt/presentation.xml inside it.');
  }

  progress(14, 'Measuring how each image is used…');
  const rels = [];
  for (const name of order.filter((n) => n.endsWith('.rels'))) {
    const xml = getText(name);
    if (xml) rels.push(...ooxml.parseRelationships(name, xml));
  }

  const slideSize = readSlideSize(getText('ppt/presentation.xml'));
  const displaySizes = preset.resample
    ? planDisplaySizes(order, getText, rels, slideSize, { dpi: preset.dpi, overscan: preset.overscan })
    : new Map();

  const referenced = new Set(rels.map((r) => r.resolved).filter(Boolean));
  const mediaNames = order.filter(isMedia);

  const finalPath = new Map(); // original -> new name, or null if deleted
  const removed = new Set();
  const taken = new Set(order);

  // --- 1. media nothing points at ------------------------------------------
  if (stripUnused) {
    for (const name of mediaNames) {
      if (referenced.has(name)) continue;
      report.unusedRemoved += 1;
      report.unusedBytes += parts.get(name).blob.size;
      removed.add(name);
      finalPath.set(name, null);
      taken.delete(name);
    }
  }

  // --- 2. byte-identical duplicates ----------------------------------------
  // Hashing every file would mean reading the whole deck again, so only files
  // that already share an exact byte length are worth comparing.
  progress(17, 'Looking for duplicated media…');
  const live = mediaNames.filter((n) => !removed.has(n));
  const bySize = new Map();
  for (const name of live) {
    const size = parts.get(name).blob.size;
    if (!bySize.has(size)) bySize.set(size, []);
    bySize.get(size).push(name);
  }

  const canonical = new Map();
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const byHash = new Map();
    for (const name of group) {
      const key = await sha256(parts.get(name).blob);
      if (!byHash.has(key)) byHash.set(key, name);
      else {
        const keep = byHash.get(key);
        canonical.set(name, keep);
        removed.add(name);
        finalPath.set(name, null);
        taken.delete(name);
        report.duplicatesRemoved += 1;
        report.duplicateBytes += parts.get(name).blob.size;
      }
    }
  }

  // --- 3. re-encode what is left -------------------------------------------
  const survivors = live.filter((n) => !removed.has(n));
  let index = 0;

  for (const name of survivors) {
    index += 1;
    const pct = 20 + (index / Math.max(1, survivors.length)) * 66;
    const blob = parts.get(name).blob;

    if (AV_RE.test(name)) {
      report.video.count += 1;
      report.video.before += blob.size;
      continue;
    }
    if (!IMAGE_RE.test(name)) continue;

    report.images.count += 1;
    report.images.before += blob.size;
    progress(pct, `Optimising images… ${index} of ${survivors.length}`);

    if (VECTOR.test(name) || !canDecode(name)) { report.images.after += blob.size; continue; }

    // An image may be reached through several relationships, including from
    // duplicates just folded in, so honour the largest demand.
    let target = displaySizes.get(name) || null;
    for (const [dupe, keep] of canonical) {
      if (keep !== name) continue;
      const other = displaySizes.get(dupe);
      if (!other) continue;
      target = target ? { w: Math.max(target.w, other.w), h: Math.max(target.h, other.h) } : other;
    }

    let result = null;
    try {
      result = await recodeImage(blob, name, target, preset);
    } catch (e) {
      report.warnings.push(`Left ${name.split('/').pop()} untouched (${e.message}).`);
    }

    if (result) {
      const dot = name.lastIndexOf('.');
      const newName = uniqueName(name.slice(0, dot) + result.ext, taken);
      if (newName !== name) { taken.delete(name); taken.add(newName); parts.delete(name); }
      parts.set(newName, { blob: result.blob });
      finalPath.set(name, newName);
      report.images.changed += 1;
      report.images.after += result.blob.size;
    } else {
      report.images.after += blob.size;
    }
  }

  if (report.video.count) {
    report.warnings.push(
      `${report.video.count} embedded video or audio file(s) totalling ${(report.video.before / 1e6).toFixed(1)} MB were passed through untouched — re-encoding video is not possible in the browser.`
    );
  }

  // --- 4. strip generated extras -------------------------------------------
  if (dropThumbnail) {
    for (const name of order.filter((n) => /^docProps\/thumbnail\./i.test(n))) {
      removed.add(name); finalPath.set(name, null); taken.delete(name); parts.delete(name);
    }
  }
  for (const name of order.filter((n) => /printerSettings/i.test(n))) {
    removed.add(name); finalPath.set(name, null); taken.delete(name); parts.delete(name);
  }
  for (const name of removed) parts.delete(name);

  // --- 5. repoint relationships ---------------------------------------------
  progress(87, 'Relinking presentation parts…');
  const byRelsFile = new Map();
  for (const r of rels) {
    if (!byRelsFile.has(r.relsFile)) byRelsFile.set(r.relsFile, []);
    byRelsFile.get(r.relsFile).push(r);
  }

  for (const [relsFile, entries] of byRelsFile) {
    const mapping = {};
    const deadIds = [];
    for (const entry of entries) {
      if (!entry.resolved) continue;
      let dest = entry.resolved;
      if (canonical.has(dest)) dest = canonical.get(dest);
      if (finalPath.has(dest)) {
        const moved = finalPath.get(dest);
        if (moved === null) { deadIds.push(entry.id); continue; }
        dest = moved;
      }
      if (dest !== entry.resolved) mapping[entry.target] = ooxml.toTarget(relsFile, dest);
    }
    let xml = getText(relsFile);
    if (!xml) continue;
    const next = ooxml.removeRelationships(ooxml.rewriteRelationships(xml, mapping), deadIds);
    if (next !== xml) setText(relsFile, next);
  }

  // --- 6. content types + repack ---------------------------------------------
  const names = [...parts.keys()];
  const ct = getText('[Content_Types].xml');
  if (ct) setText('[Content_Types].xml', ooxml.syncContentTypes(ct, names, removed));

  let out = await writePackage(parts, [...parts.keys()]);

  // Hard guarantee: never hand back something bigger than what came in.
  if (out.size >= file.size) {
    out = file;
    report.compressedSize = file.size;
    report.images.after = report.images.before;
    report.duplicatesRemoved = 0; report.duplicateBytes = 0;
    report.unusedRemoved = 0; report.unusedBytes = 0;
    report.unchanged = true;
    report.warnings.push(
      'This deck is already about as small as it can get without visibly degrading it, so it was left unchanged. Try "Maximum shrink" if you need it smaller.'
    );
  } else {
    report.compressedSize = out.size;
  }

  progress(100, 'Finished.');
  return { blob: out, report };
}

self.onmessage = async (e) => {
  const { file, preset, options } = e.data;
  try {
    const { blob, report } = await run(file, preset, options || {});
    post({ type: 'done', blob, report });
  } catch (err) {
    post({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
