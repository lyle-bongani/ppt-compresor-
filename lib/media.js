'use strict';

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const sharp = require('sharp');

const run = promisify(execFile);

sharp.cache(false);
sharp.concurrency(Math.max(1, Math.min(4, os.cpus().length - 1)));

/**
 * libspng effort level. sharp's default is 7; pushing it to 10 gains a couple
 * of percent and costs several times the CPU, which is not a trade worth making
 * on a deck with hundreds of large images.
 */
const PNG_EFFORT = 7;

const RASTER = new Set(['jpeg', 'png', 'webp', 'tiff', 'bmp']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.avi', '.wmv', '.mkv', '.mpg', '.mpeg']);
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.wma', '.aiff']);

/** Vector and metafile formats are already tiny and must never be rasterised. */
const UNTOUCHABLE = new Set(['.emf', '.wmf', '.svg', '.gif']);

let ffmpegChecked = null;
async function hasFfmpeg() {
  if (ffmpegChecked !== null) return ffmpegChecked;
  try {
    await run('ffmpeg', ['-version'], { timeout: 5000 });
    ffmpegChecked = true;
  } catch {
    ffmpegChecked = false;
  }
  return ffmpegChecked;
}

/**
 * Re-encode one image so it is no larger than it is ever displayed.
 *
 * Returns `{ buffer, ext }` when a smaller encoding was found, otherwise null
 * (in which case the original file is kept byte-for-byte). Every candidate is
 * measured against the original -- the tool never makes a file bigger.
 */
async function recodeImage(absPath, targetPx, preset) {
  const ext = path.extname(absPath).toLowerCase();
  if (UNTOUCHABLE.has(ext)) return null;

  const original = await fsp.readFile(absPath);
  let meta;
  try {
    meta = await sharp(original, { failOn: 'none' }).metadata();
  } catch {
    return null; // unreadable or exotic -- leave it exactly as it is
  }
  if (!meta.format || !RASTER.has(meta.format)) return null;
  if (meta.pages && meta.pages > 1) return null; // animated / multi-page

  // Lossless mode never touches JPEG or WebP: any re-encode of a lossy codec
  // throws away information, which is precisely what "lossless" rules out.
  if (!preset.resample && (meta.format === 'jpeg' || meta.format === 'webp')) return null;

  let width = meta.width || 0;
  let height = meta.height || 0;
  if (!width || !height) return null;

  let resize = null;
  if (preset.resample && targetPx) {
    const w = Math.max(16, Math.round(targetPx.w));
    const h = Math.max(16, Math.round(targetPx.h));
    if (w < width || h < height) {
      resize = { width: Math.min(w, width), height: Math.min(h, height) };
    }
  }

  let opaque = true;
  let entropy = 7;
  if (meta.hasAlpha) {
    try {
      const stats = await sharp(original, { failOn: 'none' }).stats();
      opaque = stats.isOpaque;
      if (typeof stats.entropy === 'number') entropy = stats.entropy;
    } catch {
      opaque = false;
    }
  } else {
    try {
      const stats = await sharp(original, { failOn: 'none' }).stats();
      if (typeof stats.entropy === 'number') entropy = stats.entropy;
    } catch {
      /* entropy stays at the photographic default */
    }
  }

  const base = () => {
    const pipe = sharp(original, { failOn: 'none' }).rotate();
    return resize
      ? pipe.resize({ ...resize, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      : pipe;
  };

  // `entropy` separates photographs (high, ~6-8) from flat graphics such as
  // screenshots, charts, diagrams and logos (low, under ~5).
  const PHOTOGRAPHIC = 5.2;
  const candidates = [];

  if (opaque && preset.resample) {
    // Flattening onto white is safe here: `opaque` means no pixel is
    // transparent, so nothing visible changes.
    candidates.push({
      ext: '.jpeg',
      make: () =>
        base()
          .flatten({ background: '#ffffff' })
          .jpeg({
            quality: preset.jpegQuality,
            mozjpeg: true,
            progressive: true,
            chromaSubsampling: preset.jpegQuality >= 88 ? '4:4:4' : '4:2:0'
          })
          .toBuffer()
    });
  }

  // PNG is always worth trying, even for opaque images. Screenshots, charts and
  // line art come out both smaller and visibly cleaner as PNG -- JPEG puts
  // ringing artefacts around text and hard edges. The only case worth skipping
  // is a genuine photograph already stored as JPEG, where PNG cannot win and
  // encoding one just burns CPU.
  // Encoding a PNG of a photograph is both pointless (JPEG wins by an order of
  // magnitude) and by far the slowest thing this tool can do, so skip it
  // whenever JPEG is available and the image is clearly photographic. On a
  // large, photo-heavy deck this is the difference between minutes and hours.
  const jpegWillWin = opaque && preset.resample && entropy >= PHOTOGRAPHIC;
  const pngIsHopeless = meta.format === 'jpeg' && entropy >= PHOTOGRAPHIC;
  if (!jpegWillWin && !pngIsHopeless) {
    candidates.push({
      ext: '.png',
      make: () => base().png({ compressionLevel: 9, effort: PNG_EFFORT }).toBuffer()
    });
    // Palette quantisation is only sane for flat graphics. Photographs with
    // soft gradients would band badly, so they never reach this branch.
    if (preset.pngPalette && entropy < PHOTOGRAPHIC) {
      candidates.push({
        ext: '.png',
        make: () =>
          base().png({ compressionLevel: 9, effort: PNG_EFFORT, palette: true, quality: 90 }).toBuffer()
      });
    }
  }

  let best = null;
  for (const candidate of candidates) {
    try {
      const buffer = await candidate.make();
      if (!best || buffer.length < best.buffer.length) best = { buffer, ext: candidate.ext };
    } catch {
      /* one failed encoder must not sink the whole file */
    }
  }

  // Require a real win. Shuffling bytes for a 2% gain is not worth the churn.
  if (!best || best.buffer.length >= original.length * 0.98) return null;
  return best;
}

/**
 * Transcode embedded video with ffmpeg when it is installed. Embedded video is
 * usually the single largest thing in a multi-hundred-megabyte deck.
 */
async function recodeVideo(absPath, preset) {
  if (!preset.recodeVideo) return null;
  if (!(await hasFfmpeg())) return null;

  const stat = await fsp.stat(absPath);
  const tmp = path.join(path.dirname(absPath), `.__recode_${path.basename(absPath)}.mp4`);
  const crf = preset.id === 'max' ? 30 : 26;
  const maxWidth = preset.id === 'max' ? 1280 : 1920;

  try {
    await run(
      'ffmpeg',
      ['-y', '-i', absPath,
        '-vf', `scale='min(${maxWidth},iw)':-2`,
        '-c:v', 'libx264', '-crf', String(crf), '-preset', 'medium',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        '-c:a', 'aac', '-b:a', '128k',
        tmp],
      { timeout: 30 * 60 * 1000, maxBuffer: 1 << 24 }
    );
    const out = await fsp.stat(tmp);
    if (out.size >= stat.size * 0.95) {
      await fsp.unlink(tmp).catch(() => {});
      return null;
    }
    return { tmpPath: tmp, ext: '.mp4', size: out.size };
  } catch {
    await fsp.unlink(tmp).catch(() => {});
    return null;
  }
}

module.exports = { recodeImage, recodeVideo, hasFfmpeg, VIDEO_EXT, AUDIO_EXT };
