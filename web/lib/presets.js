/**
 * Compression presets.
 *
 * `dpi` is the resolution an image is resampled to based on the size it is
 * ACTUALLY displayed at on the slide. A photo shown in a 4-inch-wide box at
 * 150 DPI only ever needs 600px of width — anything beyond that is data the
 * projector physically cannot show.
 *
 * `overscan` is headroom on top of that, so grouped or scaled shapes and zoomed
 * presentation modes still have spare pixels.
 */
export const PRESETS = {
  lossless: {
    id: 'lossless',
    label: 'Lossless',
    blurb: 'Zero pixel changes. Dedupe, strip orphans and repack only.',
    resample: false,
    dpi: null,
    overscan: 1,
    jpegQuality: null,
    expect: '5–20% smaller'
  },
  high: {
    id: 'high',
    label: 'High quality',
    blurb: 'Print-grade 200 DPI. Safe for decks exported to PDF.',
    resample: true,
    dpi: 200,
    overscan: 1.25,
    jpegQuality: 0.9,
    expect: '40–80% smaller'
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    blurb: 'Visually identical on any screen or projector. Recommended.',
    resample: true,
    dpi: 150,
    overscan: 1.25,
    jpegQuality: 0.82,
    expect: '75–95% smaller'
  },
  max: {
    id: 'max',
    label: 'Maximum shrink',
    blurb: 'Smallest possible file. Slight softening on full-bleed photos.',
    resample: true,
    dpi: 110,
    overscan: 1.1,
    jpegQuality: 0.72,
    expect: '85–97% smaller'
  }
};

export const DEFAULT_PRESET = 'balanced';
