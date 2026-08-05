'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');

const { compressPptx } = require('./lib/compress');
const { PRESETS, DEFAULT_PRESET } = require('./lib/presets');

const PORT = Number(process.env.PORT) || 3000;
const MAX_BYTES = Number(process.env.MAX_UPLOAD_MB || 2048) * 1024 * 1024;
const JOB_TTL_MS = 60 * 60 * 1000;

const UPLOAD_DIR = path.join(os.tmpdir(), 'pptx-compressor', 'uploads');
const OUTPUT_DIR = path.join(os.tmpdir(), 'pptx-compressor', 'outputs');

const app = express();
const jobs = new Map();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.pptx`)
  }),
  limits: { fileSize: MAX_BYTES, files: 1 }
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

// Hosting platforms poll this to decide whether the container is alive.
app.get('/healthz', (_req, res) => res.json({ ok: true, jobs: jobs.size }));

app.get('/api/presets', (_req, res) => {
  res.json({
    default: DEFAULT_PRESET,
    maxUploadMb: Math.round(MAX_BYTES / 1024 / 1024),
    presets: Object.values(PRESETS).map(({ id, label, blurb, expect }) => ({ id, label, blurb, expect }))
  });
});

app.post('/api/compress', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({
        error: tooBig
          ? `That file is over the ${Math.round(MAX_BYTES / 1024 / 1024)} MB limit for this server.`
          : err.message
      });
    }
    if (!req.file) return res.status(400).json({ error: 'No file was uploaded.' });

    const original = req.file.originalname || 'presentation.pptx';
    if (!/\.pptx?$/i.test(original)) {
      await fsp.unlink(req.file.path).catch(() => {});
      return res.status(400).json({
        error: 'Only .pptx files are supported. Open a legacy .ppt in PowerPoint and "Save As" .pptx first.'
      });
    }

    const id = crypto.randomUUID();
    const outName = original.replace(/\.pptx?$/i, '') + ' (compressed).pptx';
    const outPath = path.join(OUTPUT_DIR, `${id}.pptx`);

    const job = {
      id,
      status: 'running',
      pct: 1,
      message: 'Queued…',
      inputPath: req.file.path,
      outPath,
      outName,
      originalSize: req.file.size,
      report: null,
      error: null,
      createdAt: Date.now()
    };
    jobs.set(id, job);
    res.status(202).json({ id });

    const preset = PRESETS[req.body.preset] ? req.body.preset : DEFAULT_PRESET;
    const options = {
      preset,
      stripUnused: req.body.stripUnused !== 'false',
      dropThumbnail: req.body.dropThumbnail !== 'false'
    };

    try {
      job.report = await compressPptx(job.inputPath, outPath, options, (p) => {
        job.pct = p.pct;
        job.message = p.message;
      });
      job.status = 'done';
      job.pct = 100;
      job.message = 'Finished.';
    } catch (e) {
      job.status = 'error';
      job.error = e.message || 'Compression failed.';
    } finally {
      fsp.unlink(job.inputPath).catch(() => {});
    }
  });
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Unknown or expired job.' });
  res.json({
    status: job.status,
    pct: job.pct,
    message: job.message,
    error: job.error,
    report: job.report,
    filename: job.outName
  });
});

app.get('/api/download/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done') return res.status(404).send('Not ready.');
  res.download(job.outPath, job.outName, (err) => {
    if (err && !res.headersSent) res.status(500).end();
  });
});

// Scratch files are transient by design: nothing the user uploads is retained.
setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.createdAt > cutoff) continue;
    jobs.delete(id);
    fsp.unlink(job.outPath).catch(() => {});
    fsp.unlink(job.inputPath).catch(() => {});
  }
}, 10 * 60 * 1000).unref();

(async () => {
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  await fsp.mkdir(OUTPUT_DIR, { recursive: true });
  app.listen(PORT, () => {
    console.log(`\n  PPTX Compressor running at  http://localhost:${PORT}`);
    console.log(`  Max upload: ${Math.round(MAX_BYTES / 1024 / 1024)} MB\n`);
  });
})();
