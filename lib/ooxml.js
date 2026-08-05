'use strict';

const fsp = require('fs/promises');
const path = require('path');

const EMU_PER_INCH = 914400;

/** Walk a directory tree and return every file path relative to `root`, POSIX-style. */
async function listFiles(root, prefix = '') {
  const out = [];
  const entries = await fsp.readdir(path.join(root, prefix), { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(root, rel)));
    else out.push(rel);
  }
  return out;
}

/**
 * Extension of a package part, lower-cased and without the dot.
 * `path.extname` is wrong here: it reports "" for `_rels/.rels`, whose
 * extension in OOXML terms is very much "rels".
 */
function extOf(file) {
  const base = path.posix.basename(file);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return '';
  if (dot === 0) return base.slice(1).toLowerCase();
  return base.slice(dot + 1).toLowerCase();
}

const readText = (root, rel) => fsp.readFile(path.join(root, rel), 'utf8');
const writeText = (root, rel, text) => fsp.writeFile(path.join(root, rel), text, 'utf8');

/**
 * Resolve a relationship Target (e.g. "../media/image3.png") against the part
 * that owns the .rels file, producing a package-root-relative path.
 *
 *   ppt/slides/_rels/slide1.xml.rels + "../media/image3.png"
 *     -> ppt/media/image3.png
 */
function resolveTarget(relsFile, target) {
  const clean = target.split('#')[0].replace(/\\/g, '/');
  if (/^[a-z]+:\/\//i.test(clean)) return null; // external resource
  if (clean.startsWith('/')) return clean.slice(1);
  const ownerDir = path.posix.dirname(path.posix.dirname(relsFile)); // strip /_rels
  return path.posix.normalize(path.posix.join(ownerDir, clean));
}

/** Inverse of resolveTarget: express `abs` relative to the owner of `relsFile`. */
function toTarget(relsFile, abs) {
  const ownerDir = path.posix.dirname(path.posix.dirname(relsFile));
  return path.posix.relative(ownerDir, abs);
}

const REL_RE = /<Relationship\b[^>]*>/g;
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : null;
};

/** Parse every `*.rels` part into { relsFile, id, type, target, resolved }. */
async function readRelationships(root, files) {
  const rels = [];
  for (const file of files.filter((f) => f.endsWith('.rels'))) {
    let xml;
    try {
      xml = await readText(root, file);
    } catch {
      continue;
    }
    for (const tag of xml.match(REL_RE) || []) {
      if (attr(tag, 'TargetMode') === 'External') continue;
      const target = attr(tag, 'Target');
      if (!target) continue;
      rels.push({
        relsFile: file,
        id: attr(tag, 'Id'),
        type: attr(tag, 'Type') || '',
        target,
        resolved: resolveTarget(file, target)
      });
    }
  }
  return rels;
}

/**
 * Rewrite Target attributes in a .rels part. `mapping` is keyed by the original
 * raw Target string. Only the attribute value is touched, so every other byte
 * of the relationship -- id, type, ordering -- survives untouched.
 */
async function rewriteRelationships(root, relsFile, mapping) {
  if (!Object.keys(mapping).length) return;
  const xml = await readText(root, relsFile);
  const next = xml.replace(REL_RE, (tag) => {
    const target = attr(tag, 'Target');
    if (target == null || !(target in mapping)) return tag;
    return tag.replace(/(\bTarget=")[^"]*(")/, `$1${mapping[target]}$2`);
  });
  if (next !== xml) await writeText(root, relsFile, next);
}

const MIME = {
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  emf: 'image/x-emf',
  wmf: 'image/x-wmf',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav'
};

/**
 * Ensure `[Content_Types].xml` declares a Default for every extension present,
 * and drop Overrides pointing at parts we removed. PowerPoint refuses to open
 * a package whose content types do not cover its parts.
 */
async function syncContentTypes(root, files, removedParts) {
  const rel = '[Content_Types].xml';
  let xml;
  try {
    xml = await readText(root, rel);
  } catch {
    return;
  }

  const declared = new Set(
    (xml.match(/<Default\b[^>]*>/g) || [])
      .map((t) => (attr(t, 'Extension') || '').toLowerCase())
      .filter(Boolean)
  );

  const additions = [];
  for (const file of files) {
    const ext = extOf(file);
    if (!ext || declared.has(ext) || !MIME[ext]) continue;
    declared.add(ext);
    additions.push(`<Default Extension="${ext}" ContentType="${MIME[ext]}"/>`);
  }

  let next = xml;
  if (additions.length) {
    next = next.replace(/(<Types\b[^>]*>)/, `$1${additions.join('')}`);
  }

  if (removedParts && removedParts.size) {
    next = next.replace(/<Override\b[^>]*\/>/g, (tag) => {
      const part = (attr(tag, 'PartName') || '').replace(/^\//, '');
      return removedParts.has(part) ? '' : tag;
    });
  }

  if (next !== xml) await writeText(root, rel, next);
}

module.exports = {
  EMU_PER_INCH,
  extOf,
  listFiles,
  readText,
  writeText,
  resolveTarget,
  toTarget,
  readRelationships,
  rewriteRelationships,
  syncContentTypes
};
