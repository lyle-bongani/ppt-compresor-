'use strict';

/**
 * Compression presets.
 *
 * `dpi` is the effective resolution an image is resampled to, based on the size
 * it is ACTUALLY displayed at on the slide. A photo shown in a 4-inch-wide box
 * at 150 DPI only ever needs 600px of width -- anything beyond that is data the
 * projector physically cannot show.
 *
 * `overscan` is headroom applied on top of that, so grouped/scaled shapes and
 * zoomed presentation modes still have spare pixels.
 */
const PRESETS = {
  lossless: {
    id: 'lossless',
    label: 'Lossless',
    blurb: 'Zero pixel changes. Repack, dedupe, strip junk only.',
    resample: false,
    dpi: null,
    overscan: 1,
    jpegQuality: null,
    pngPalette: false,
    recodeVideo: false,
    expect: '5-20% smaller'
  },
  high: {
    id: 'high',
    label: 'High quality',
    blurb: 'Print-grade 200 DPI. Safe for decks that get exported to PDF.',
    resample: true,
    dpi: 200,
    overscan: 1.25,
    jpegQuality: 88,
    pngPalette: false,
    recodeVideo: false,
    expect: '40-80% smaller'
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    blurb: 'Visually identical on any screen or projector. Recommended.',
    resample: true,
    dpi: 150,
    overscan: 1.25,
    jpegQuality: 82,
    pngPalette: true,
    recodeVideo: true,
    expect: '80-95% smaller'
  },
  max: {
    id: 'max',
    label: 'Maximum shrink',
    blurb: 'Smallest possible file. Slight softening on full-bleed photos.',
    resample: true,
    dpi: 110,
    overscan: 1.1,
    jpegQuality: 72,
    pngPalette: true,
    recodeVideo: true,
    expect: '90-98% smaller'
  }
};

const DEFAULT_PRESET = 'balanced';

module.exports = { PRESETS, DEFAULT_PRESET };
