#!/usr/bin/env node
'use strict';

/**
 * Command-line front end, for batches and for anyone who would rather not
 * bother with the browser.
 *
 *   node cli.js deck.pptx
 *   node cli.js deck.pptx -o small.pptx -p max
 *   node cli.js *.pptx -p balanced
 */

const fsp = require('fs/promises');
const path = require('path');
const { compressPptx } = require('./lib/compress');
const { PRESETS, DEFAULT_PRESET } = require('./lib/presets');

const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

function parseArgs(argv) {
  const inputs = [];
  const opts = { preset: DEFAULT_PRESET, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-p' || arg === '--preset') opts.preset = argv[++i];
    else if (arg === '-o' || arg === '--out') opts.out = argv[++i];
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else inputs.push(arg);
  }
  return { inputs, opts };
}

function usage() {
  console.log(`
  Usage: node cli.js <file.pptx...> [options]

    -p, --preset <name>   ${Object.keys(PRESETS).join(' | ')}   (default: ${DEFAULT_PRESET})
    -o, --out <path>      output path (single input only)
    -h, --help            show this

  Presets:
${Object.values(PRESETS).map((p) => `    ${p.id.padEnd(9)} ${p.blurb}  [${p.expect}]`).join('\n')}
`);
}

(async () => {
  const { inputs, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !inputs.length) { usage(); process.exit(inputs.length ? 0 : 1); }
  if (!PRESETS[opts.preset]) {
    console.error(`Unknown preset "${opts.preset}". Choose one of: ${Object.keys(PRESETS).join(', ')}`);
    process.exit(1);
  }
  if (opts.out && inputs.length > 1) {
    console.error('--out only works with a single input file.');
    process.exit(1);
  }

  let totalBefore = 0;
  let totalAfter = 0;

  for (const input of inputs) {
    const out = opts.out || input.replace(/\.pptx$/i, '') + '.compressed.pptx';
    const name = path.basename(input);
    let last = '';

    process.stdout.write(`\n${name}\n`);
    const report = await compressPptx(input, out, { preset: opts.preset }, (p) => {
      if (p.message === last) return;
      last = p.message;
      process.stdout.write(`  ${String(p.pct).padStart(3)}%  ${p.message}\n`);
    });

    totalBefore += report.originalSize;
    totalAfter += report.compressedSize;
    const pct = Math.round(((report.originalSize - report.compressedSize) / report.originalSize) * 100);

    console.log(`  ${mb(report.originalSize)} → ${mb(report.compressedSize)}   ${pct}% smaller`);
    if (report.images.count) {
      console.log(`  images    ${report.images.changed}/${report.images.count} recoded   ${mb(report.images.before)} → ${mb(report.images.after)}`);
    }
    if (report.video.count) {
      console.log(`  av        ${report.video.changed}/${report.video.count} recoded   ${mb(report.video.before)} → ${mb(report.video.after)}`);
    }
    if (report.duplicatesRemoved) console.log(`  dupes     ${report.duplicatesRemoved} merged      −${mb(report.duplicateBytes)}`);
    if (report.unusedRemoved) console.log(`  orphans   ${report.unusedRemoved} removed     −${mb(report.unusedBytes)}`);
    for (const w of report.warnings) console.log(`  note      ${w}`);
    console.log(`  → ${out}`);
  }

  if (inputs.length > 1) {
    const pct = Math.round(((totalBefore - totalAfter) / totalBefore) * 100);
    console.log(`\nTotal: ${mb(totalBefore)} → ${mb(totalAfter)}   ${pct}% smaller\n`);
  }
})().catch((e) => { console.error(`\nError: ${e.message}\n`); process.exit(1); });
