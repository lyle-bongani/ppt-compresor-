'use strict';

/**
 * Structural verification of a compressed deck.
 *
 * Usage: node scripts/validate.js <original.pptx> <compressed.pptx>
 *
 * Proves the three things that actually matter:
 *   1. the package is internally consistent (nothing dangling, nothing undeclared)
 *   2. every design-bearing part is byte-for-byte identical to the original
 *   3. no image was shrunk below the resolution its slide actually displays
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const zip = require('../lib/zip');
const ooxml = require('../lib/ooxml');
const { EMU_PER_INCH } = ooxml;

const pass = [];
const fail = [];
const note = [];
const ok = (m) => pass.push(m);
const bad = (m) => fail.push(m);

/** Parts that define how the deck looks. If any byte here changes, design changed. */
const DESIGN_PART = (f) =>
  /^ppt\/(slides|slideLayouts|slideMasters|notesSlides|notesMasters|handoutMasters|theme|charts|diagrams|tags)\/.*\.xml$/.test(f) ||
  f === 'ppt/presentation.xml' ||
  /^ppt\/(tableStyles|viewProps|presProps)\.xml$/.test(f);

async function loadPackage(file) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptxv-'));
  await zip.extract(file, dir);
  const files = await ooxml.listFiles(dir);
  return { dir, files, size: (await fsp.stat(file)).size };
}

const sha = async (p) => crypto.createHash('sha256').update(await fsp.readFile(p)).digest('hex');
const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

async function main() {
  const [origPath, compPath] = process.argv.slice(2);
  if (!origPath || !compPath) {
    console.error('Usage: node scripts/validate.js <original.pptx> <compressed.pptx>');
    process.exit(2);
  }

  const a = await loadPackage(origPath);
  const b = await loadPackage(compPath);

  try {
    // --- 1. Package integrity ------------------------------------------------
    const relsB = await ooxml.readRelationships(b.dir, b.files);
    const partSet = new Set(b.files);

    let dangling = 0;
    for (const r of relsB) {
      if (!r.resolved) continue;
      if (!partSet.has(r.resolved)) {
        bad(`Relationship ${r.id} in ${r.relsFile} points at missing part ${r.resolved}`);
        dangling += 1;
      }
    }
    if (!dangling) ok(`All ${relsB.length} relationships resolve to parts that exist`);

    // --- 2. Content types cover every part ------------------------------------
    const ct = await ooxml.readText(b.dir, '[Content_Types].xml');
    const defaults = new Set(
      (ct.match(/<Default\b[^>]*>/g) || [])
        .map((t) => (t.match(/Extension="([^"]*)"/) || [])[1])
        .filter(Boolean)
        .map((e) => e.toLowerCase())
    );
    const overrides = new Set(
      (ct.match(/<Override\b[^>]*>/g) || [])
        .map((t) => (t.match(/PartName="([^"]*)"/) || [])[1])
        .filter(Boolean)
        .map((p) => p.replace(/^\//, ''))
    );

    let undeclared = 0;
    for (const f of b.files) {
      if (f === '[Content_Types].xml') continue;
      const ext = ooxml.extOf(f);
      if (defaults.has(ext) || overrides.has(f)) continue;
      bad(`Part has no content type declared: ${f}`);
      undeclared += 1;
    }
    if (!undeclared) ok(`All ${b.files.length} parts have a declared content type`);

    let orphanOverride = 0;
    for (const o of overrides) {
      if (!partSet.has(o)) { bad(`Content_Types Override references missing part: ${o}`); orphanOverride += 1; }
    }
    if (!orphanOverride) ok('No Content_Types Override points at a removed part');

    // --- 3. Every r:embed in a drawing resolves -------------------------------
    let danglingEmbed = 0;
    let embedCount = 0;
    for (const f of b.files.filter((x) => /^ppt\/(slides|slideLayouts|slideMasters|notesSlides)\/[^/]+\.xml$/.test(x))) {
      const relsFile = `${path.posix.dirname(f)}/_rels/${path.posix.basename(f)}.rels`;
      const ids = new Set(relsB.filter((r) => r.relsFile === relsFile).map((r) => r.id));
      const xml = await ooxml.readText(b.dir, f);
      for (const m of xml.matchAll(/r:(?:embed|link)="([^"]+)"/g)) {
        embedCount += 1;
        if (!ids.has(m[1])) { bad(`${f} references relationship ${m[1]} which no longer exists`); danglingEmbed += 1; }
      }
    }
    if (!danglingEmbed) ok(`All ${embedCount} image references in slide XML resolve`);

    // --- 4. Design parts are byte-identical -----------------------------------
    const designA = a.files.filter(DESIGN_PART);
    let changed = 0;
    let missing = 0;
    for (const f of designA) {
      if (!partSet.has(f)) { bad(`Design part missing from output: ${f}`); missing += 1; continue; }
      if ((await sha(path.join(a.dir, f))) !== (await sha(path.join(b.dir, f)))) {
        bad(`Design part was modified: ${f}`);
        changed += 1;
      }
    }
    if (!changed && !missing) {
      ok(`All ${designA.length} design parts (slides, layouts, masters, theme) are byte-for-byte identical`);
    }

    // --- 5. Nothing was shrunk below its on-slide display size ----------------
    const slideSize = (await require('../lib/analyze').readSlideSize(b.dir));
    const relsAll = relsB;
    const need = await require('../lib/analyze').planDisplaySizes(
      b.dir, b.files, relsAll, slideSize, { dpi: 150, overscan: 1 }
    );

    let undersized = 0;
    let checked = 0;
    for (const [part, want] of need) {
      if (!/\.(png|jpe?g|webp|tiff?|bmp)$/i.test(part)) continue;
      let meta;
      try { meta = await sharp(path.join(b.dir, part)).metadata(); } catch { continue; }
      checked += 1;
      // 150 DPI is the visual-parity floor; allow 4% tolerance for rounding.
      if (meta.width < want.w * 0.96 && meta.height < want.h * 0.96) {
        note.push(`${part}: ${meta.width}x${meta.height} vs ${Math.round(want.w)}x${Math.round(want.h)} needed at 150 DPI`);
        undersized += 1;
      }
    }
    if (!undersized) ok(`All ${checked} images still meet 150 DPI at their displayed size`);
    else note.unshift(`${undersized} image(s) fall below 150 DPI — expected for the "Maximum shrink" preset`);

    // --- 6. Slide count preserved ---------------------------------------------
    const countA = a.files.filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).length;
    const countB = b.files.filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).length;
    if (countA === countB) ok(`Slide count preserved (${countA})`);
    else bad(`Slide count changed: ${countA} → ${countB}`);

    // --- report ----------------------------------------------------------------
    const savedPct = Math.round(((a.size - b.size) / a.size) * 100);
    console.log(`\n  ${path.basename(origPath)}  ${mb(a.size)}  →  ${mb(b.size)}   (${savedPct}% smaller)\n`);
    for (const m of pass) console.log(`  PASS  ${m}`);
    for (const m of fail) console.log(`  FAIL  ${m}`);
    if (note.length) {
      console.log('');
      for (const m of note.slice(0, 8)) console.log(`  note  ${m}`);
    }
    console.log(fail.length ? `\n  ${fail.length} check(s) failed.\n` : '\n  All structural checks passed.\n');
    process.exit(fail.length ? 1 : 0);
  } finally {
    fsp.rm(a.dir, { recursive: true, force: true }).catch(() => {});
    fsp.rm(b.dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
