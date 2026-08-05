'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const zip = require('./zip');
const ooxml = require('./ooxml');
const { readSlideSize, planDisplaySizes } = require('./analyze');
const { recodeImage, recodeVideo, hasFfmpeg, VIDEO_EXT, AUDIO_EXT } = require('./media');
const { PRESETS, DEFAULT_PRESET } = require('./presets');

const isMedia = (f) => f.startsWith('ppt/media/');
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.tiff', '.tif', '.bmp', '.webp', '.gif', '.emf', '.wmf']);

function sha1(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    fs.createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/** Find a free package path when a re-encode changes an extension. */
function uniqueName(desired, taken) {
  if (!taken.has(desired)) return desired;
  const dir = path.posix.dirname(desired);
  const ext = path.posix.extname(desired);
  const stem = path.posix.basename(desired, ext);
  for (let i = 2; ; i += 1) {
    const candidate = `${dir}/${stem}_c${i}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Compress a .pptx in place-safe fashion: everything is done in a scratch
 * directory and written to `outPath`. The input file is never modified.
 */
async function compressPptx(inputPath, outPath, options = {}, onProgress = () => {}) {
  const preset = PRESETS[options.preset] || PRESETS[DEFAULT_PRESET];
  const stripUnused = options.stripUnused !== false;
  const dropThumbnail = options.dropThumbnail !== false;

  const originalSize = (await fsp.stat(inputPath)).size;
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptxc-'));
  const report = {
    preset: preset.id,
    originalSize,
    compressedSize: 0,
    images: { count: 0, changed: 0, before: 0, after: 0 },
    video: { count: 0, changed: 0, before: 0, after: 0 },
    duplicatesRemoved: 0,
    duplicateBytes: 0,
    unusedRemoved: 0,
    unusedBytes: 0,
    warnings: []
  };

  try {
    onProgress({ stage: 'unpack', pct: 3, message: 'Unpacking presentation…' });
    await zip.extract(inputPath, work);

    let files = await ooxml.listFiles(work);
    if (!files.includes('ppt/presentation.xml')) {
      throw new Error('That does not look like a PowerPoint file (no ppt/presentation.xml inside).');
    }

    onProgress({ stage: 'analyze', pct: 10, message: 'Measuring how each image is used…' });
    const rels = await ooxml.readRelationships(work, files);
    const slideSize = await readSlideSize(work);
    const displaySizes = preset.resample
      ? await planDisplaySizes(work, files, rels, slideSize, { dpi: preset.dpi, overscan: preset.overscan })
      : new Map();

    const referenced = new Set(rels.map((r) => r.resolved).filter(Boolean));
    const mediaFiles = files.filter(isMedia);

    /** finalPath[originalPackagePath] = where that part ends up (or null = deleted) */
    const finalPath = new Map();
    const removed = new Set();
    const taken = new Set(files);

    // --- 1. Drop media nothing points at -------------------------------------
    if (stripUnused) {
      for (const file of mediaFiles) {
        if (referenced.has(file)) continue;
        const size = (await fsp.stat(path.join(work, file))).size;
        report.unusedRemoved += 1;
        report.unusedBytes += size;
        removed.add(file);
        finalPath.set(file, null);
        taken.delete(file);
      }
    }

    // --- 2. Collapse byte-identical media ------------------------------------
    const live = mediaFiles.filter((f) => !removed.has(f));
    const byHash = new Map();
    for (const file of live) {
      const key = await sha1(path.join(work, file));
      if (!byHash.has(key)) byHash.set(key, []);
      byHash.get(key).push(file);
    }
    const canonical = new Map(); // duplicate -> canonical
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      const [keep, ...dupes] = group;
      for (const dupe of dupes) {
        const size = (await fsp.stat(path.join(work, dupe))).size;
        canonical.set(dupe, keep);
        removed.add(dupe);
        finalPath.set(dupe, null);
        taken.delete(dupe);
        report.duplicatesRemoved += 1;
        report.duplicateBytes += size;
      }
    }

    // --- 3. Re-encode what is left -------------------------------------------
    const survivors = live.filter((f) => !removed.has(f));
    const ffmpegAvailable = await hasFfmpeg();
    let done = 0;

    for (const file of survivors) {
      done += 1;
      const pct = 15 + Math.round((done / Math.max(1, survivors.length)) * 70);
      const ext = path.extname(file).toLowerCase();
      const abs = path.join(work, file);
      const before = (await fsp.stat(abs)).size;

      if (IMAGE_EXT.has(ext)) {
        report.images.count += 1;
        report.images.before += before;
        onProgress({ stage: 'images', pct, message: `Optimising images… ${done}/${survivors.length}` });

        // An image can be reached through several relationships (including from
        // duplicates we just folded in), so take the largest demand.
        let target = displaySizes.get(file) || null;
        for (const [dupe, keep] of canonical) {
          if (keep !== file) continue;
          const other = displaySizes.get(dupe);
          if (!other) continue;
          target = target ? { w: Math.max(target.w, other.w), h: Math.max(target.h, other.h) } : other;
        }

        let result = null;
        try {
          result = await recodeImage(abs, target, preset);
        } catch (e) {
          report.warnings.push(`Left ${path.posix.basename(file)} untouched (${e.message}).`);
        }

        if (result) {
          const newPath = uniqueName(
            `${path.posix.dirname(file)}/${path.posix.basename(file, path.posix.extname(file))}${result.ext}`,
            taken
          );
          if (newPath !== file) {
            taken.delete(file);
            taken.add(newPath);
            await fsp.unlink(abs);
          }
          await fsp.writeFile(path.join(work, newPath), result.buffer);
          finalPath.set(file, newPath);
          report.images.changed += 1;
          report.images.after += result.buffer.length;
        } else {
          report.images.after += before;
        }
        continue;
      }

      if (VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext)) {
        report.video.count += 1;
        report.video.before += before;
        onProgress({ stage: 'video', pct, message: `Processing embedded media… ${done}/${survivors.length}` });

        let result = null;
        if (VIDEO_EXT.has(ext)) result = await recodeVideo(abs, preset);

        if (result) {
          const newPath = uniqueName(
            `${path.posix.dirname(file)}/${path.posix.basename(file, path.posix.extname(file))}${result.ext}`,
            taken
          );
          await fsp.unlink(abs);
          taken.delete(file);
          taken.add(newPath);
          await fsp.rename(result.tmpPath, path.join(work, newPath));
          finalPath.set(file, newPath);
          report.video.changed += 1;
          report.video.after += result.size;
        } else {
          report.video.after += before;
          if (VIDEO_EXT.has(ext) && !ffmpegAvailable && preset.recodeVideo) {
            report.warnings.push(
              `Embedded video (${(before / 1e6).toFixed(1)} MB) was left as-is — install ffmpeg and add it to PATH to shrink video too.`
            );
          }
        }
      }
    }

    // --- 4. Strip the generated preview thumbnail ----------------------------
    if (dropThumbnail) {
      for (const file of files.filter((f) => /^docProps\/thumbnail\./i.test(f))) {
        removed.add(file);
        finalPath.set(file, null);
        taken.delete(file);
      }
    }
    for (const file of files.filter((f) => /printerSettings/i.test(f))) {
      removed.add(file);
      finalPath.set(file, null);
      taken.delete(file);
    }

    // --- 5. Point every relationship at where its part actually lives --------
    onProgress({ stage: 'rewrite', pct: 88, message: 'Relinking presentation parts…' });
    const relsByFile = new Map();
    for (const r of rels) {
      if (!relsByFile.has(r.relsFile)) relsByFile.set(r.relsFile, []);
      relsByFile.get(r.relsFile).push(r);
    }

    for (const [relsFile, entries] of relsByFile) {
      const mapping = {};
      const deadIds = [];
      for (const entry of entries) {
        if (!entry.resolved) continue;
        let dest = entry.resolved;
        if (canonical.has(dest)) dest = canonical.get(dest); // duplicate -> kept copy
        if (finalPath.has(dest)) {
          const moved = finalPath.get(dest);
          if (moved === null) {
            deadIds.push(entry.id);
            continue;
          }
          dest = moved;
        }
        if (dest !== entry.resolved) mapping[entry.target] = ooxml.toTarget(relsFile, dest);
      }

      await ooxml.rewriteRelationships(work, relsFile, mapping);

      // Relationships to parts we deleted (thumbnail, orphaned media) must go
      // too, or PowerPoint reports the file as corrupt.
      if (deadIds.length) {
        const xml = await ooxml.readText(work, relsFile);
        const next = xml.replace(/<Relationship\b[^>]*\/?>/g, (tag) => {
          const m = tag.match(/\bId="([^"]*)"/);
          return m && deadIds.includes(m[1]) ? '' : tag;
        });
        if (next !== xml) await ooxml.writeText(work, relsFile, next);
      }
    }

    // --- 6. Repack ------------------------------------------------------------
    onProgress({ stage: 'pack', pct: 93, message: 'Rebuilding the .pptx package…' });
    files = await ooxml.listFiles(work);
    await ooxml.syncContentTypes(work, files, removed);

    files = await ooxml.listFiles(work);
    report.compressedSize = await zip.repack(work, files, outPath);

    // Hard guarantee: never hand back something bigger than what came in.
    // A deck can already be fully optimised, or use media that genuinely does
    // not re-encode well. In that case the original is the correct answer.
    if (report.compressedSize >= originalSize) {
      await fsp.copyFile(inputPath, outPath);
      report.compressedSize = originalSize;
      report.images.after = report.images.before;
      report.video.after = report.video.before;
      report.duplicatesRemoved = 0;
      report.duplicateBytes = 0;
      report.unusedRemoved = 0;
      report.unusedBytes = 0;
      report.unchanged = true;
      report.warnings.push(
        'This deck is already about as small as it can get without visibly degrading it, so it was returned unchanged. Try the "Maximum shrink" level if you need it smaller.'
      );
    }

    onProgress({ stage: 'done', pct: 100, message: 'Finished.' });
    return report;
  } finally {
    fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { compressPptx };
