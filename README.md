# PPTX Compressor

Shrinks oversized PowerPoint files. Slides, layouts, masters, theme, fonts,
animations and speaker notes come out **byte-for-byte identical** — only the
media inside the package is touched.

There are two builds of the same pipeline:

| | `web/` — browser build | `server.js` / `cli.js` — Node build |
|---|---|---|
| Runs | entirely on the visitor's device | on a server, or your own machine |
| Hosting | **free static files** — Vercel, Cloudflare Pages, GitHub Pages | needs a container host with a real disk |
| File size limit | your own RAM | whatever the host allows |
| Uploads | none — the file never leaves the device | the file is uploaded |
| Video | passed through untouched | re-encoded via ffmpeg |
| Encoder | browser JPEG/PNG | mozjpeg + libvips (slightly better) |

**The browser build is the one to deploy publicly.** It is free to host, has no
upload step, no timeout, and no size ceiling. The Node build exists for batch
work on your own machine and for decks that are mostly video.

Measured results on generated test decks:

| Build | Input | Preset | Output | Time |
|---|---|---|---|---|
| Node | 185 MB | balanced | **13 MB** (93%) | 14 s |
| Browser | 77 MB | balanced | **0.42 MB** (99%) | 5 s |
| Browser | 77 MB | lossless | 47 MB (39%) | 14 s |

## Running locally

```bash
npm install
node scripts/serve-static.js     # browser build  -> http://localhost:8080
npm start                        # Node server    -> http://localhost:3000
```

The browser build needs to be served over HTTP even locally — ES modules and
Web Workers cannot load from `file://`.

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

### The browser build — free, and what you almost certainly want

`web/` is static files with no build step. Deploy it anywhere that serves
static content, at zero cost, with no size or timeout limits — because nothing
is ever uploaded.

**Vercel** — `vercel.json` is already configured to publish `web/`. Import the
repo and deploy; no settings to change. (Vercel's 4.5 MB body limit applies
only to serverless functions, and there are none here.)

**GitHub Pages** — `.github/workflows/pages.yml` is already committed. In the
repo, go to Settings → Pages → Source → **GitHub Actions**, then push. It
publishes automatically on every commit to `main`. All asset paths are relative,
so serving from a `/repo-name/` subpath works.

**Cloudflare Pages** — connect the repo, set build command to none and output
directory to `web`.

Requirements on the visitor's side: any current browser (Chrome, Edge, Firefox,
Safari 16.4+) and enough free RAM for the deck. It must be served over HTTPS or
localhost, since it uses `crypto.subtle` to detect duplicate images — every host
above provides HTTPS by default.

### The Node build — only if you need video re-encoding

**This will not run on Vercel, Netlify, or Cloudflare Workers.** Those are
serverless: they cap request bodies (Vercel is 4.5 MB), have short execution
timeouts, and give you no writable disk. A 1 GB upload needs none of those
limits.

Use a container host with a real filesystem:

```bash
docker build -t pptx-compressor .
docker run -p 3000:3000 -e MAX_UPLOAD_MB=2048 pptx-compressor
```

### Which host — this depends entirely on your file sizes

The binding constraint is **not** disk or RAM. It is the platform's HTTP
timeout, because a 1 GB upload occupies a single long-lived request.

Upload time for 1 GB at the user's **upload** speed (usually far slower than
their download speed):

| Upload speed | 1 GB takes |
|---|---|
| 10 Mbps | ~14 min |
| 25 Mbps | ~5.5 min |
| 50 Mbps | ~2.7 min |
| 100 Mbps | ~1.4 min |

Against that:

| Host | HTTP timeout | Verdict |
|---|---|---|
| **Railway** | **5 min, cannot be raised** | Great up to ~300 MB. 1 GB fails unless the user has 30+ Mbps up. |
| **Render** (free) | spins down after 15 min idle, 512 MB RAM | Not viable — sharp needs more RAM than that. Paid tier only. |
| **Fly.io** | 60 s *idle* (an active upload keeps it alive); raising the hard limit needs Pro or a support request | Workable, but large uploads are a known sore spot. |
| **VPS** (Hetzner, DigitalOcean) | whatever you configure | The only option with no ceiling. |

**If your files are mostly under ~300 MB → Railway.** Connect the GitHub repo,
it detects the `Dockerfile`, done in about ten minutes.

**If you genuinely need 1 GB → a VPS.** A Hetzner CX22 (2 vCPU, 4 GB RAM, 40 GB
NVMe, ~€4.35/mo) fits this workload well and costs less than most PaaS free-tier
upgrades. Put nginx in front with:

```nginx
client_max_body_size 2048m;
proxy_read_timeout   1800s;
proxy_send_timeout   1800s;
proxy_request_buffering off;   # stream to the app instead of buffering 1 GB to disk first
```

### The architecture that removes the problem entirely

For 1 GB uploads at any real scale, stop sending the file through the app
server. Have the browser upload straight to object storage (Cloudflare R2 or S3)
using a presigned URL, then hand the app only the object key. The upload never
touches your server, so no platform HTTP timeout applies, and you can host the
app itself anywhere — including Railway.

That is a meaningful change to `server.js` and the frontend, not a config flag,
but it is the correct design if 1 GB files are the normal case rather than the
exception.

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
web/                       BROWSER BUILD — deploy this, it is free to host
  index.html  app.js       UI
  worker.js                the pipeline, in a Web Worker
  lib/analyze.js           works out each image's true on-screen size
  lib/imaging.js           canvas-based resampling and re-encoding
  lib/ooxml.js             relationships, content types, package paths
  lib/presets.js           quality levels
  vendor/fflate.js         ZIP reader/writer (vendored, no CDN)

server.js                  NODE BUILD — HTTP server, uploads, job tracking
cli.js                     command-line front end
lib/compress.js            the pipeline
lib/media.js               image and video re-encoding (sharp + ffmpeg)
lib/zip.js                 streaming extract and repack
lib/{analyze,ooxml,presets}.js   Node counterparts of the web/lib modules
public/                    UI for the Node server

scripts/validate.js        proves an output is structurally sound
scripts/make-test-deck.js  generates a bloated deck for testing
scripts/serve-static.js    dev server for the browser build
```

The two builds deliberately keep separate copies of the analysis code: the Node
side reads from disk, the browser side works on strings in memory. The logic is
the same, and `scripts/validate.js` is run against the output of both.

## Limits

- **`.pptx` only.** Legacy `.ppt` is a completely different binary format — open
  it in PowerPoint and "Save As" `.pptx` first.
- **Browser build: no video re-encoding.** Browsers cannot transcode video, so
  embedded media passes through untouched and you are told how much it accounts
  for. A deck that is mostly video needs the Node build.
- **Browser build: lossless mode skips images with transparency.** A 2D canvas
  stores colour premultiplied by alpha, so any pixel with alpha below 255 would
  lose precision on the round trip. Rather than quietly break the guarantee,
  those images are left untouched. Opaque images round-trip exactly — verified
  at zero differing subpixels across a 3200×2133 photo.
- **Vector media is never touched.** EMF, WMF and SVG are already small, and
  rasterising them would genuinely damage quality.
- **Animated GIFs are left alone**, to avoid flattening them.
- **Embedded fonts are left alone.** Subsetting them risks breaking glyphs.
- **Embedded video needs ffmpeg.** Without it you get a warning telling you how
  much video was left untouched.
