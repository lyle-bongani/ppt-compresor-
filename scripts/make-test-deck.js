'use strict';

/**
 * Builds a deliberately bloated but structurally valid .pptx for testing:
 *   - big photographic PNGs displayed in small boxes  (resampling win)
 *   - the same logo stored once per slide                (dedupe win)
 *   - one image no slide references                      (orphan win)
 *   - a preview thumbnail                                (strip win)
 *
 * Usage: node scripts/make-test-deck.js [outPath] [slideCount]
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const sharp = require('sharp');

const EMU = 914400;
const SLIDES = Number(process.argv[3]) || 8;
const OUT = process.argv[2] || path.join(__dirname, '..', 'test-deck.pptx');

const xmlDoc = (body) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n${body}`;

const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PML = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const DML = 'http://schemas.openxmlformats.org/drawingml/2006/main';

const rnd = (seed) => {
  let s = (seed * 2654435761) % 2147483647;
  return () => {
    s = (s * 48271) % 2147483647;
    return s / 2147483647;
  };
};

/**
 * A photographic-looking image.
 *
 * Real photos are mostly smooth tone with fine grain on top -- that is exactly
 * what JPEG is built for and what PNG handles badly. Generating flat pseudo-
 * random noise instead would produce an image with the opposite characteristics
 * and make the whole test meaningless, so we build low-frequency colour fields
 * (a small random image scaled up) and composite fine grain over them.
 */
async function photo(w, h, seed) {
  const next = rnd(seed);

  const blobW = 48;
  const blobH = 32;
  const blobs = Buffer.alloc(blobW * blobH * 3);
  for (let i = 0; i < blobs.length; i += 3) {
    blobs[i] = Math.floor(next() * 256);
    blobs[i + 1] = Math.floor(next() * 256);
    blobs[i + 2] = Math.floor(next() * 256);
  }
  const field = await sharp(blobs, { raw: { width: blobW, height: blobH, channels: 3 } })
    .resize(w, h, { kernel: 'lanczos3' })
    .toBuffer();

  const grainSize = w * h;
  const grain = Buffer.alloc(grainSize * 4);
  for (let i = 0; i < grainSize; i += 1) {
    const v = Math.floor(next() * 256);
    grain[i * 4] = v;
    grain[i * 4 + 1] = v;
    grain[i * 4 + 2] = v;
    grain[i * 4 + 3] = 26; // ~10% opacity, i.e. film-grain strength
  }

  return sharp(field, { raw: { width: w, height: h, channels: 3 } })
    .composite([{ input: grain, raw: { width: w, height: h, channels: 4 }, blend: 'over' }])
    .png({ compressionLevel: 3 })
    .toBuffer();
}

/** A flat vector-ish graphic that should quantise well. */
async function logo(w, h) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect width="100%" height="100%" fill="#0d1017"/>
    <circle cx="${w * 0.3}" cy="${h / 2}" r="${h * 0.3}" fill="#ff6a3d"/>
    <rect x="${w * 0.45}" y="${h * 0.4}" width="${w * 0.45}" height="${h * 0.2}" fill="#e8edf5"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png({ compressionLevel: 3 }).toBuffer();
}

const theme = xmlDoc(`<a:theme xmlns:a="${DML}" name="Test"><a:themeElements>
<a:clrScheme name="T"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>
<a:fontScheme name="T"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
<a:fmtScheme name="T">
<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
</a:fmtScheme></a:themeElements></a:theme>`);

const emptySpTree = (name) => `<p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>`;

const slideMaster = xmlDoc(`<p:sldMaster xmlns:a="${DML}" xmlns:r="${REL}" xmlns:p="${PML}">
${emptySpTree()}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`);

const slideLayout = xmlDoc(`<p:sldLayout xmlns:a="${DML}" xmlns:r="${REL}" xmlns:p="${PML}" type="blank" preserve="1">
${emptySpTree()}</p:sldLayout>`);

/** One slide: a big photo in a 6x4in box, plus a small logo in a 1.2x0.6in box. */
function slideXml(i) {
  const pic = (id, name, rid, xIn, yIn, wIn, hIn, srcRect = '') => `
<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
<p:blipFill><a:blip r:embed="${rid}"/>${srcRect}<a:stretch><a:fillRect/></a:stretch></p:blipFill>
<p:spPr><a:xfrm><a:off x="${Math.round(xIn * EMU)}" y="${Math.round(yIn * EMU)}"/><a:ext cx="${Math.round(wIn * EMU)}" cy="${Math.round(hIn * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;

  // Every third slide crops its photo, exercising the srcRect compensation path.
  const crop = i % 3 === 0 ? '<a:srcRect l="15000" t="10000" r="15000" b="10000"/>' : '';

  return xmlDoc(`<p:sld xmlns:a="${DML}" xmlns:r="${REL}" xmlns:p="${PML}"><p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
${pic(2, `Photo ${i}`, 'rId2', 0.6, 0.8, 6, 4, crop)}
${pic(3, `Logo ${i}`, 'rId3', 11.2, 6.4, 1.2, 0.6)}
</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
}

const relsDoc = (items) =>
  xmlDoc(`<Relationships xmlns="${RELS_NS}">${items
    .map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${r.target}"/>`)
    .join('')}</Relationships>`);

const T = {
  slideMaster: `${REL}/slideMaster`,
  slideLayout: `${REL}/slideLayout`,
  slide: `${REL}/slide`,
  theme: `${REL}/theme`,
  image: `${REL}/image`,
  presentation: `${REL}/officeDocument`,
  core: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  thumbnail: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail'
};

(async () => {
  const parts = new Map(); // package path -> Buffer|string

  console.log(`Generating ${SLIDES} slides of deliberately oversized media…`);
  const logoBuf = await logo(1400, 700); // ~10x larger than the 1.2in box needs
  const thumb = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#334' } })
    .jpeg({ quality: 95 })
    .toBuffer();

  parts.set('docProps/thumbnail.jpeg', thumb);
  parts.set('ppt/theme/theme1.xml', theme);
  parts.set('ppt/slideMasters/slideMaster1.xml', slideMaster);
  parts.set('ppt/slideLayouts/slideLayout1.xml', slideLayout);

  parts.set('ppt/slideMasters/_rels/slideMaster1.xml.rels', relsDoc([
    { id: 'rId1', type: T.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
    { id: 'rId2', type: T.theme, target: '../theme/theme1.xml' }
  ]));
  parts.set('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relsDoc([
    { id: 'rId1', type: T.slideMaster, target: '../slideMasters/slideMaster1.xml' }
  ]));

  for (let i = 1; i <= SLIDES; i += 1) {
    // 3200x2133 photo shown at 6x4 inches -- ~533 DPI of pure waste.
    parts.set(`ppt/media/photo${i}.png`, await photo(3200, 2133, i));
    // The identical logo written under a different name on every slide.
    parts.set(`ppt/media/logo${i}.png`, logoBuf);
    parts.set(`ppt/slides/slide${i}.xml`, slideXml(i));
    parts.set(`ppt/slides/_rels/slide${i}.xml.rels`, relsDoc([
      { id: 'rId1', type: T.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: T.image, target: `../media/photo${i}.png` },
      { id: 'rId3', type: T.image, target: `../media/logo${i}.png` }
    ]));
    process.stdout.write(`\r  slide ${i}/${SLIDES}`);
  }
  process.stdout.write('\n');

  // Referenced by nothing at all.
  parts.set('ppt/media/orphan.png', await photo(2400, 1600, 99));

  const slideIds = Array.from({ length: SLIDES }, (_, i) =>
    `<p:sldId id="${256 + i}" r:id="rId${10 + i}"/>`).join('');

  parts.set('ppt/presentation.xml', xmlDoc(
    `<p:presentation xmlns:a="${DML}" xmlns:r="${REL}" xmlns:p="${PML}" saveSubsetFonts="1">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
<p:sldIdLst>${slideIds}</p:sldIdLst>
<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`));

  parts.set('ppt/_rels/presentation.xml.rels', relsDoc([
    { id: 'rId1', type: T.slideMaster, target: 'slideMasters/slideMaster1.xml' },
    { id: 'rId2', type: T.theme, target: 'theme/theme1.xml' },
    ...Array.from({ length: SLIDES }, (_, i) => ({
      id: `rId${10 + i}`, type: T.slide, target: `slides/slide${i + 1}.xml`
    }))
  ]));

  parts.set('docProps/core.xml', xmlDoc(
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Bloated Test Deck</dc:title></cp:coreProperties>`));

  parts.set('_rels/.rels', relsDoc([
    { id: 'rId1', type: T.presentation, target: 'ppt/presentation.xml' },
    { id: 'rId2', type: T.core, target: 'docProps/core.xml' },
    { id: 'rId3', type: T.thumbnail, target: 'docProps/thumbnail.jpeg' }
  ]));

  const overrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    ...Array.from({ length: SLIDES }, (_, i) =>
      `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
  ].join('');

  parts.set('[Content_Types].xml', xmlDoc(
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="jpeg" ContentType="image/jpeg"/>
${overrides}</Types>`));

  await fsp.mkdir(path.dirname(OUT), { recursive: true });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(OUT);
    const zip = archiver('zip', { zlib: { level: 6 } });
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    zip.append(parts.get('[Content_Types].xml'), { name: '[Content_Types].xml' });
    for (const [name, data] of parts) {
      if (name === '[Content_Types].xml') continue;
      zip.append(data, { name });
    }
    zip.finalize();
  });

  const size = (await fsp.stat(OUT)).size;
  console.log(`\nWrote ${OUT}`);
  console.log(`Size: ${(size / 1024 / 1024).toFixed(1)} MB`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
