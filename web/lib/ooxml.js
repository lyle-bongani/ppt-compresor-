/**
 * OOXML package helpers — pure string operations, no filesystem.
 *
 * Everything here works on the raw XML text of a package part, so the same
 * logic runs unchanged in a Web Worker.
 */

export const EMU_PER_INCH = 914400;

/**
 * Extension of a package part, lower-cased, without the dot.
 * Note `_rels/.rels`, whose extension in OOXML terms is "rels" even though a
 * naive "text after the last dot" split would call it a dotfile with none.
 */
export function extOf(file) {
  const base = file.slice(file.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return '';
  if (dot === 0) return base.slice(1).toLowerCase();
  return base.slice(dot + 1).toLowerCase();
}

const dirname = (p) => {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
};

/** Collapse "a/b/../c" to "a/c". */
function normalize(p) {
  const out = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/**
 * Resolve a relationship Target against the part that owns the .rels file:
 *   ppt/slides/_rels/slide1.xml.rels + "../media/image3.png"
 *     -> ppt/media/image3.png
 */
export function resolveTarget(relsFile, target) {
  const clean = target.split('#')[0].replace(/\\/g, '/');
  if (/^[a-z]+:\/\//i.test(clean)) return null; // external
  if (clean.startsWith('/')) return clean.slice(1);
  return normalize(`${dirname(dirname(relsFile))}/${clean}`);
}

/** Inverse of resolveTarget: express `abs` relative to the owner of `relsFile`. */
export function toTarget(relsFile, abs) {
  const from = dirname(dirname(relsFile)).split('/').filter(Boolean);
  const to = abs.split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i += 1;
  return [...Array(from.length - i).fill('..'), ...to.slice(i)].join('/');
}

const REL_RE = /<Relationship\b[^>]*>/g;

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : null;
};

/** Parse one .rels part into { relsFile, id, type, target, resolved } records. */
export function parseRelationships(relsFile, xml) {
  const out = [];
  for (const tag of xml.match(REL_RE) || []) {
    if (attr(tag, 'TargetMode') === 'External') continue;
    const target = attr(tag, 'Target');
    if (!target) continue;
    out.push({
      relsFile,
      id: attr(tag, 'Id'),
      type: attr(tag, 'Type') || '',
      target,
      resolved: resolveTarget(relsFile, target)
    });
  }
  return out;
}

/**
 * Repoint Target attributes. `mapping` is keyed by the original raw Target
 * string; only that attribute's value changes, so ids, types and ordering
 * survive byte-for-byte.
 */
export function rewriteRelationships(xml, mapping) {
  if (!mapping || !Object.keys(mapping).length) return xml;
  return xml.replace(REL_RE, (tag) => {
    const target = attr(tag, 'Target');
    if (target == null || !(target in mapping)) return tag;
    return tag.replace(/(\bTarget=")[^"]*(")/, `$1${mapping[target]}$2`);
  });
}

/** Drop whole <Relationship> elements by Id — used when a part was deleted. */
export function removeRelationships(xml, ids) {
  if (!ids || !ids.length) return xml;
  const dead = new Set(ids);
  return xml.replace(/<Relationship\b[^>]*\/?>/g, (tag) => {
    const id = attr(tag, 'Id');
    return id && dead.has(id) ? '' : tag;
  });
}

const MIME = {
  jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', tiff: 'image/tiff', tif: 'image/tiff',
  emf: 'image/x-emf', wmf: 'image/x-wmf', svg: 'image/svg+xml',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav'
};

/**
 * Declare a Default for every extension present and drop Overrides pointing at
 * parts we removed. PowerPoint refuses to open a package whose content types do
 * not cover its parts.
 */
export function syncContentTypes(xml, fileNames, removedParts) {
  const declared = new Set(
    (xml.match(/<Default\b[^>]*>/g) || [])
      .map((t) => (attr(t, 'Extension') || '').toLowerCase())
      .filter(Boolean)
  );

  const additions = [];
  for (const file of fileNames) {
    const ext = extOf(file);
    if (!ext || declared.has(ext) || !MIME[ext]) continue;
    declared.add(ext);
    additions.push(`<Default Extension="${ext}" ContentType="${MIME[ext]}"/>`);
  }

  let next = xml;
  if (additions.length) next = next.replace(/(<Types\b[^>]*>)/, `$1${additions.join('')}`);

  if (removedParts && removedParts.size) {
    next = next.replace(/<Override\b[^>]*\/?>/g, (tag) => {
      const part = (attr(tag, 'PartName') || '').replace(/^\//, '');
      return removedParts.has(part) ? '' : tag;
    });
  }
  return next;
}
