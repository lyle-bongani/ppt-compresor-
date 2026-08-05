'use strict';

const path = require('path');
const { EMU_PER_INCH, readText, resolveTarget } = require('./ooxml');

/**
 * Works out how large every embedded image is ACTUALLY rendered on the slide.
 *
 * This is where the real savings come from. A phone photo pasted into a deck is
 * commonly 4000x3000 but sits in a 3-inch box -- 96% of its pixels can never
 * reach the screen. We read the shape geometry to find the true display size,
 * then resample to match. The slide XML itself is never modified, so layout,
 * animation, fonts and design are untouched.
 */

/** Slide canvas size in EMU, e.g. 12192000 x 6858000 for 16:9. */
async function readSlideSize(root) {
  try {
    const xml = await readText(root, 'ppt/presentation.xml');
    const m = xml.match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/);
    if (m) return { cx: Number(m[1]), cy: Number(m[2]) };
  } catch {
    /* fall through to the 16:9 default */
  }
  return { cx: 12192000, cy: 6858000 };
}

/** XML parts that can position a picture on screen. */
const isDrawingPart = (f) =>
  /^ppt\/(slides|slideLayouts|slideMasters|notesSlides|notesMasters|handoutMasters|charts|diagrams)\/[^/]+\.xml$/.test(f);

const PIC_RE = /<p:pic\b[\s\S]*?<\/p:pic>/g;
const EXT_RE = /<a:ext\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"[^>]*\/?>/g;
const EMBED_RE = /r:(?:embed|link)="([^"]+)"/g;
const SRC_RECT_RE = /<a:srcRect\b([^>]*)\/?>/;

const pct = (s, name) => {
  const m = s.match(new RegExp(`\\b${name}="(-?\\d+)"`));
  return m ? Number(m[1]) / 100000 : 0;
};

/**
 * Return a map of package path -> { w, h } in pixels: the largest size at which
 * that image is ever displayed anywhere in the deck, in device pixels at `dpi`.
 */
async function planDisplaySizes(root, files, rels, slideSize, { dpi, overscan }) {
  const slideW = (slideSize.cx / EMU_PER_INCH) * dpi;
  const slideH = (slideSize.cy / EMU_PER_INCH) * dpi;

  // relsFile -> (relId -> resolved package path)
  const byPart = new Map();
  for (const r of rels) {
    if (!r.resolved || !r.id) continue;
    if (!byPart.has(r.relsFile)) byPart.set(r.relsFile, new Map());
    byPart.get(r.relsFile).set(r.id, r.resolved);
  }

  const sizes = new Map();
  const bump = (mediaPath, w, h) => {
    const prev = sizes.get(mediaPath);
    if (!prev) sizes.set(mediaPath, { w, h });
    else sizes.set(mediaPath, { w: Math.max(prev.w, w), h: Math.max(prev.h, h) });
  };

  for (const file of files.filter(isDrawingPart)) {
    const relsFile = `${path.posix.dirname(file)}/_rels/${path.posix.basename(file)}.rels`;
    const idMap = byPart.get(relsFile);
    if (!idMap) continue;

    let xml;
    try {
      xml = await readText(root, file);
    } catch {
      continue;
    }

    const seen = new Set();

    // Pictures: read the shape's own extent, and undo any crop so the hidden
    // region still has enough source pixels behind it.
    for (const block of xml.match(PIC_RE) || []) {
      const embed = block.match(/r:(?:embed|link)="([^"]+)"/);
      if (!embed) continue;
      const media = idMap.get(embed[1]);
      if (!media) continue;
      seen.add(embed[1]);

      EXT_RE.lastIndex = 0;
      let cx = 0;
      let cy = 0;
      let m;
      while ((m = EXT_RE.exec(block))) {
        cx = Math.max(cx, Number(m[1]));
        cy = Math.max(cy, Number(m[2]));
      }
      if (!cx || !cy) {
        bump(media, slideW, slideH);
        continue;
      }

      let visibleW = 1;
      let visibleH = 1;
      const crop = block.match(SRC_RECT_RE);
      if (crop) {
        visibleW = Math.max(0.02, 1 - pct(crop[1], 'l') - pct(crop[1], 'r'));
        visibleH = Math.max(0.02, 1 - pct(crop[1], 't') - pct(crop[1], 'b'));
      }

      const w = ((cx / EMU_PER_INCH) * dpi * overscan) / visibleW;
      const h = ((cy / EMU_PER_INCH) * dpi * overscan) / visibleH;
      bump(media, Math.min(w, slideW * 4), Math.min(h, slideH * 4));
    }

    // Anything else referencing an image -- backgrounds, shape fills, table cell
    // fills -- gets the full slide canvas as a conservative upper bound.
    EMBED_RE.lastIndex = 0;
    let e;
    while ((e = EMBED_RE.exec(xml))) {
      if (seen.has(e[1])) continue;
      const media = idMap.get(e[1]);
      if (media) bump(media, slideW * overscan, slideH * overscan);
    }
  }

  return sizes;
}

module.exports = { readSlideSize, planDisplaySizes };
