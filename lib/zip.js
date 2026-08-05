'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const yauzl = require('yauzl');
const archiver = require('archiver');

/**
 * A .pptx is just a ZIP (OOXML package). We stream it to disk rather than
 * loading it into memory, so a 1 GB deck does not blow up the process.
 */

/** Reject entries that would escape the extraction directory (zip-slip). */
function safeJoin(root, entryName) {
  const normalized = path.normalize(entryName).replace(/^(\.\.[\\/])+/, '');
  const target = path.join(root, normalized);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe path in archive: ${entryName}`);
  }
  return target;
}

/**
 * Extract every entry to `destDir`, preserving the internal path layout.
 * Returns the ordered list of entry names as they appeared in the original zip.
 */
function extract(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(new Error(`Not a readable .pptx file: ${err.message}`));

      const order = [];
      zip.on('error', reject);
      zip.on('end', () => resolve(order));

      zip.on('entry', (entry) => {
        const isDir = /[\\/]$/.test(entry.fileName);
        let target;
        try {
          target = safeJoin(destDir, entry.fileName);
        } catch (e) {
          return reject(e);
        }

        if (isDir) {
          fsp.mkdir(target, { recursive: true }).then(() => zip.readEntry(), reject);
          return;
        }

        order.push(entry.fileName);
        zip.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr) return reject(streamErr);
          fsp
            .mkdir(path.dirname(target), { recursive: true })
            .then(() => {
              const out = fs.createWriteStream(target);
              readStream.pipe(out);
              out.on('close', () => zip.readEntry());
              out.on('error', reject);
              readStream.on('error', reject);
            })
            .catch(reject);
        });
      });

      zip.readEntry();
    });
  });
}

/**
 * Formats where deflate provably buys nothing, so we store them instead.
 *
 * PNG is deliberately NOT on this list. A PNG saved by another tool at a low
 * compression level can still deflate substantially, and storing it would make
 * the output bigger than the input we were handed.
 */
const INCOMPRESSIBLE = new Set([
  '.jpg', '.jpeg', '.webp', '.mp4', '.m4v', '.mov', '.mkv',
  '.mp3', '.m4a', '.aac', '.wmv', '.avi', '.zip', '.docx', '.xlsx', '.pptx'
]);

/**
 * Rebuild the package. `[Content_Types].xml` must be the first entry for the
 * file to be a valid OOXML package, so it is added ahead of everything else.
 * Media that is already entropy-coded is stored rather than deflated -- it
 * saves CPU on large decks and gains essentially nothing.
 */
function repack(srcDir, entryNames, outPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const zip = archiver('zip', { zlib: { level: 9 } });

    out.on('close', () => resolve(zip.pointer()));
    out.on('error', reject);
    zip.on('warning', (w) => {
      if (w.code !== 'ENOENT') reject(w);
    });
    zip.on('error', reject);
    zip.pipe(out);

    const ordered = [...entryNames].sort((a, b) => {
      if (a === '[Content_Types].xml') return -1;
      if (b === '[Content_Types].xml') return 1;
      return 0;
    });

    for (const name of ordered) {
      const abs = path.join(srcDir, name);
      if (!fs.existsSync(abs)) continue;
      const ext = path.extname(name).toLowerCase();
      zip.append(fs.createReadStream(abs), {
        name,
        store: INCOMPRESSIBLE.has(ext)
      });
    }

    zip.finalize();
  });
}

module.exports = { extract, repack };
