# PPTX Compressor

Shrinks oversized PowerPoint files. Slides, layouts, masters, theme, fonts,
animations and speaker notes come out **byte-for-byte identical** — only the
media inside the package is touched.

Measured on a 185 MB test deck: **185 MB → 13 MB (93%) in 14 seconds.**

```bash
npm install
npm start
```

Then open http://localhost:3000.

---

## How much can it actually save?

| Level | What it does | Typical result |
|---|---|---|
| **Lossless** | No pixel is altered. Re-encodes PNG at max compression, merges duplicate media, deletes orphans, repacks the archive. | 5–20% (much more if the deck contains badly-saved PNGs) |
| **High quality** | Resamples images to 200 DPI at their displayed size. Safe for decks exported to print PDF. | 40–80% |
| **Balanced** *(default)* | Resamples to 150 DPI at displayed size. Visually identical when presented or exported. | 80–95% |
| **Maximum shrink** | 110 DPI, lower JPEG quality. Slight softening on full-bleed photos. | 90–98% |

### About "no quality loss"

Being straight with you: **1 GB → a few MB with mathematically zero quality loss
is not possible.** Truly lossless recompression returns 5–20%, and *Lossless*
mode does exactly that and nothing more.

The dramatic reductions come from somewhere else — throwing away resolution that
was never visible in the first place. A 4000×3000 phone photo sitting in a
3-inch-wide box on a slide is displaying about 5% of its pixels; the rest cannot
reach a screen or a printer no matter what you do. Deleting them is not
"reducing quality", it is deleting waste.

At *Balanced*, your slides look identical when presented, printed or exported to
PDF, and nothing about the design changes at all.

---

## What it does, in order

1. **Right-sizes every image.** Reads the actual shape geometry in the slide XML
   to find the exact size each image is rendered at, compensates for any crop,
   then resamples to match at the chosen DPI. Never upscales.
2. **Picks the best encoder per image.** Photographs go to mozjpeg; screenshots,
   charts and line art stay PNG (JPEG puts ringing artefacts around text).
   Transparency is always preserved. Every candidate is measured — if none beats
   the original, the original is kept untouched.
3. **Merges duplicate media.** A logo pasted onto 60 slides is usually stored 60
   times. It ends up stored once, with all 60 references repointed.
4. **Deletes orphans.** Images removed from a slide often stay in the package
   forever.
5. **Re-encodes video** to H.264/AAC when `ffmpeg` is on your PATH. Skipped with
   a warning if it isn't. (The Docker image includes it.)
6. **Strips the preview thumbnail** and printer settings, then repacks at maximum
   deflate.

It will **never** hand back a file bigger than the one you gave it — if the deck
is already optimal, you get your original back with a note saying so.

---

## Command line

```bash
node cli.js deck.pptx                        # balanced, writes deck.compressed.pptx
node cli.js deck.pptx -o small.pptx -p max
node cli.js *.pptx -p balanced               # batch
```

## Verifying a result

`validate.js` proves the output is sound rather than asking you to trust it:

```bash
node scripts/validate.js original.pptx compressed.pptx
```

It checks that every relationship resolves, every part has a declared content
type, every image reference in the slide XML still points at something, the
slide count is unchanged, no image fell below 150 DPI at its displayed size,
and — most importantly — that **every design-bearing part is byte-identical**.

To generate a deliberately bloated deck to test against:

```bash
node scripts/make-test-deck.js test-deck.pptx 8
```

---

## Putting it online

**This will not run on Vercel, Netlify, or Cloudflare Workers.** Those are
serverless: they cap request bodies (Vercel is 4.5 MB), have short execution
timeouts, and give you no writable disk. A 1 GB upload needs none of those
limits.

Use a container host with a real filesystem:

```bash
docker build -t pptx-compressor .
docker run -p 3000:3000 -e MAX_UPLOAD_MB=2048 pptx-compressor
```

Works as-is on **Railway**, **Render**, **Fly.io**, **DigitalOcean App
Platform**, or any VPS. Push the repo, point the platform at the `Dockerfile`,
done.

### Sizing

| Resource | Why |
|---|---|
| **2 GB RAM minimum** | sharp decodes images uncompressed; a 4000×3000 photo is ~36 MB in memory. 4 GB if you expect concurrent users. |
| **Disk ≥ 3× max upload** | The file is stored, extracted, and rebuilt. For 1 GB uploads, provision 4 GB+. Must be a real disk, not ephemeral overlay. |
| **Request timeout ≥ 10 min** | Uploading 1 GB over a home connection takes a while. Raise the platform's proxy timeout. |

### Things that will bite you

- **Cloudflare's free tier caps uploads at 100 MB**, silently. If your domain is
  proxied through Cloudflare (orange cloud), large uploads fail no matter how
  the app is configured. Grey-cloud the upload subdomain or use a direct host.
- **nginx** in front? Set `client_max_body_size 2048m;` and
  `proxy_read_timeout 900s;` — the defaults are 1 MB and 60 s.
- **Set `MAX_UPLOAD_MB`** to match what your host can actually take.

### Before opening it to the public

The app as shipped is built for you and your team, not for the open internet.
If you are exposing it publicly, add:

- **Rate limiting** (e.g. `express-rate-limit`) — image resampling is CPU-heavy
  and trivially abusable as a denial-of-service vector.
- **A job queue** — right now every upload processes immediately and in
  parallel, so enough simultaneous uploads will exhaust RAM.
- **Disk quota monitoring** — jobs self-delete after an hour, but a burst can
  fill the disk before that timer fires.

Uploads are deleted the moment a job finishes; outputs are deleted an hour
later. Nothing is retained and nothing is sent anywhere else.

---

## Layout

```
server.js              HTTP server, upload handling, job tracking
cli.js                 command-line front end
lib/compress.js        the pipeline
lib/analyze.js         works out each image's true on-screen size
lib/media.js           image and video re-encoding
lib/ooxml.js           relationships, content types, package paths
lib/zip.js             streaming extract and repack
lib/presets.js         quality levels
public/                the web UI
scripts/validate.js    proves an output is structurally sound
scripts/make-test-deck.js  generates a bloated deck for testing
```

## Limits

- **`.pptx` only.** Legacy `.ppt` is a completely different binary format — open
  it in PowerPoint and "Save As" `.pptx` first.
- **Vector media is never touched.** EMF, WMF and SVG are already small, and
  rasterising them would genuinely damage quality.
- **Animated GIFs are left alone**, to avoid flattening them.
- **Embedded fonts are left alone.** Subsetting them risks breaking glyphs.
- **Embedded video needs ffmpeg.** Without it you get a warning telling you how
  much video was left untouched.
