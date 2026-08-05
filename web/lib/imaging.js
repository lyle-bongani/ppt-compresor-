/**
 * Image resampling and re-encoding using only what the browser already ships:
 * `createImageBitmap` to decode and `OffscreenCanvas.convertToBlob` to encode.
 * No WASM, no CDN, nothing to install.
 */

/** Formats the browser can decode. Vector and metafile formats are excluded on
 *  purpose — they are already tiny, and rasterising them would genuinely
 *  destroy quality. */
const DECODABLE = /\.(png|jpe?g|webp|bmp)$/i;
const ANIMATED = /\.gif$/i; // could be animated; flattening would break it
export const VECTOR = /\.(emf|wmf|svg)$/i;

export const canDecode = (name) => DECODABLE.test(name) && !ANIMATED.test(name);

/**
 * Downscale in halving steps rather than one jump.
 *
 * A single drawImage from 4000px to 600px makes the browser point-sample and
 * the result crawls with aliasing — exactly the "quality loss" this tool is
 * supposed to avoid. Repeated halving keeps it clean.
 */
function drawScaled(bitmap, targetW, targetH) {
  let w = bitmap.width;
  let h = bitmap.height;
  let src = bitmap;
  let canvas = null;

  while (w > targetW * 2 && h > targetH * 2) {
    w = Math.max(targetW, Math.round(w / 2));
    h = Math.max(targetH, Math.round(h / 2));
    const step = new OffscreenCanvas(w, h);
    const sctx = step.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(src, 0, 0, w, h);
    if (canvas) src.close?.();
    src = step;
    canvas = step;
  }

  const out = new OffscreenCanvas(targetW, targetH);
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, targetW, targetH);
  return out;
}

/**
 * Decide how to encode: whether anything is transparent, and whether the image
 * is photographic or flat.
 *
 * Flat graphics — logos, charts, diagrams, screenshots — must stay PNG. JPEG
 * puts visible ringing around text and hard edges, and usually comes out larger
 * for that kind of content anyway.
 */
function inspect(canvas) {
  const w = Math.min(canvas.width, 72);
  const h = Math.min(canvas.height, 72);
  const probe = new OffscreenCanvas(w, h);
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  let opaque = true;
  const colours = new Set();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 250) opaque = false;
    // Quantise to 5 bits per channel so JPEG-ish noise does not inflate the count.
    colours.add(((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3));
  }

  const variety = colours.size / (w * h);
  return { opaque, photographic: variety > 0.18 };
}

/** Exhaustive alpha scan — a sampled probe is not good enough to back a
 *  lossless guarantee, so this looks at every pixel. */
function hasTransparency(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

const blobSize = (b) => (b ? b.size : Infinity);

/**
 * Re-encode one image. Returns `{ blob, ext }` when something smaller was
 * found, otherwise null — in which case the caller keeps the original bytes
 * exactly as they are.
 */
export async function recodeImage(blob, name, targetPx, preset) {
  if (!canDecode(name)) return null;

  let bitmap;
  try {
    // Both flags matter for fidelity. Without `colorSpaceConversion: 'none'`
    // the browser rewrites pixel values of any image carrying an ICC profile;
    // without `premultiplyAlpha: 'none'` it multiplies RGB by alpha on decode.
    // Either would silently alter the image before we had even resized it.
    bitmap = await createImageBitmap(blob, {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
  } catch {
    return null; // undecodable or exotic — leave it alone
  }

  try {
    let targetW = bitmap.width;
    let targetH = bitmap.height;

    if (preset.resample && targetPx) {
      const scale = Math.min(1, targetPx.w / bitmap.width, targetPx.h / bitmap.height);
      if (scale < 1) {
        targetW = Math.max(16, Math.round(bitmap.width * scale));
        targetH = Math.max(16, Math.round(bitmap.height * scale));
      }
    }

    const noResize = targetW === bitmap.width && targetH === bitmap.height;

    // Lossless mode must not re-encode a lossy source: decoding and re-encoding
    // a JPEG throws information away, which is exactly what it rules out.
    const lossySource = /\.(jpe?g|webp)$/i.test(name);
    if (!preset.resample && lossySource) return null;

    const canvas = drawScaled(bitmap, targetW, targetH);

    // Lossless mode makes a promise the canvas cannot always keep. A 2D canvas
    // stores colours premultiplied by alpha, so any pixel with alpha < 255
    // loses RGB precision on the round trip. That is invisible in practice but
    // it is not lossless, so if the image has ANY transparency we decline to
    // touch it rather than quietly break the guarantee. Fully opaque images
    // round-trip exactly and are safe to re-encode.
    if (!preset.resample && hasTransparency(canvas)) return null;

    const { opaque, photographic } = inspect(canvas);

    const candidates = [];
    if (opaque && preset.resample) {
      candidates.push({
        ext: '.jpeg',
        blob: await canvas.convertToBlob({ type: 'image/jpeg', quality: preset.jpegQuality })
      });
    }
    // PNG is worth trying whenever the image is not a photograph, and always in
    // lossless mode. Re-encoding a photo as PNG can only make it bigger.
    if (!photographic || !preset.resample || !opaque) {
      candidates.push({ ext: '.png', blob: await canvas.convertToBlob({ type: 'image/png' }) });
    }

    let best = null;
    for (const c of candidates) {
      if (blobSize(c.blob) < blobSize(best && best.blob)) best = c;
    }

    // Require a real win. Churning bytes for 2% is not worth it, and if nothing
    // beat the original we must not silently make the deck larger.
    if (!best || best.blob.size >= blob.size * 0.98) {
      if (noResize) return null;
      return best && best.blob.size < blob.size ? best : null;
    }
    return best;
  } finally {
    bitmap.close?.();
  }
}
