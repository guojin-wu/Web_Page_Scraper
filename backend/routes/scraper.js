const express = require('express');
const router = express.Router();
const scraper = require('../services/webScraper');
const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');

// ═══════════════════════════════════════════════════════
// WEB SCRAPER API — /api/scraper/*
// Enhanced: multi-format export, auto-detect, history,
//   scheduling, proxy config
// ═══════════════════════════════════════════════════════

// POST /start — Launch scraping
router.post('/start', async (req, res) => {
  const {
    baseUrl,
    mode = 'full',
    maxPages = 0,
    delay = 1000,
    itemSelector,
    titleSelector,
    linkSelector,
    contentSelector,
    paginationSelector,
    // Auth (optional)
    loginUrl, authUser, authPass,
    userFieldSelector, passFieldSelector, submitSelector,
    // Advanced features
    dedup = true,
    incremental = false,
    rotateUA = false,
    maxRetries = 3,
    proxyList = []
  } = req.body;

  if (!baseUrl) {
    return res.status(400).json({ error: 'Missing required field: baseUrl' });
  }

  if (scraper.getStatus().status === 'running') {
    return res.status(409).json({ error: 'Scraper is already running' });
  }

  const config = {
    baseUrl: baseUrl.replace(/\/$/, ''),
    mode,
    maxPages: Math.max(parseInt(maxPages) || 0, 0),
    delay: Math.max(parseInt(delay) || 1000, 0),
    itemSelector: itemSelector || 'article',
    titleSelector: titleSelector || 'h2, h3, .title',
    linkSelector: linkSelector || 'a[href]',
    contentSelector: contentSelector || 'article, main, .content',
    paginationSelector: paginationSelector || 'a[rel="next"]',
    // Auth
    loginUrl: loginUrl || '',
    authUser: authUser || '',
    authPass: authPass || '',
    userFieldSelector: userFieldSelector || '',
    passFieldSelector: passFieldSelector || '',
    submitSelector: submitSelector || '',
    // Advanced
    dedup: !!dedup,
    incremental: !!incremental,
    rotateUA: !!rotateUA,
    maxRetries: Math.max(parseInt(maxRetries) || 3, 1),
    proxyList: Array.isArray(proxyList) ? proxyList.filter(Boolean) : []
  };

  // Start async
  scraper.start(config).catch(err => {
    logger.error(`Unhandled web scraper error: ${err.message}`);
  });

  res.json({ message: 'Scraping started', mode });
});

// GET /status — Current status + logs
router.get('/status', (req, res) => {
  res.json(scraper.getStatus());
});

// POST /pause
router.post('/pause', (req, res) => {
  scraper.pause();
  res.json({ message: 'Scraping paused' });
});

// POST /resume
router.post('/resume', (req, res) => {
  scraper.resume();
  res.json({ message: 'Scraping resumed' });
});

// POST /cancel
router.post('/cancel', (req, res) => {
  scraper.cancel();
  res.json({ message: 'Cancellation requested' });
});

// POST /clear — Delete progress + output
router.post('/clear', (req, res) => {
  try {
    scraper.clearProgress();
    res.json({ message: 'Progress and output cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /download — Download export file (JSON)
router.get('/download', (req, res) => {
  const outputDir = process.env.OUTPUT_DIR || (process.env.VERCEL ? '/tmp/web-scraper-output' : './output');
  const exportFile = path.join(outputDir, 'scrape_export.json');
  const testFile = path.join(outputDir, 'test_output.json');

  const file = fs.existsSync(exportFile) ? exportFile : (fs.existsSync(testFile) ? testFile : null);
  if (!file) {
    return res.status(404).json({ error: 'No export file found. Run a scrape first.' });
  }

  const stat = fs.statSync(file);
  const name = path.basename(file);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', stat.size);
  fs.createReadStream(file).pipe(res);
});

// GET /download/csv — Download as CSV
router.get('/download/csv', (req, res) => {
  try {
    const csvFile = scraper.exportCSV();
    if (!csvFile) return res.status(404).json({ error: 'No data to export' });

    const stat = fs.statSync(csvFile);
    res.setHeader('Content-Disposition', 'attachment; filename="scrape_export.csv"');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Length', stat.size);
    fs.createReadStream(csvFile).pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /detect-selectors — Auto-detect CSS selectors
router.post('/detect-selectors', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Missing URL' });

  if (scraper.getStatus().status === 'running') {
    return res.status(409).json({ error: 'Cannot detect selectors while scraper is running' });
  }

  try {
    const result = await scraper.detectSelectors(url);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /history — Scrape run history
router.get('/history', (req, res) => {
  res.json(scraper.getHistory());
});

// POST /schedule — Create a new scheduled task
router.post('/schedule', (req, res) => {
  const { config, intervalMinutes } = req.body;
  if (!config || !config.baseUrl || !intervalMinutes) {
    return res.status(400).json({ error: 'Missing config or intervalMinutes' });
  }
  const result = scraper.addSchedule(config, intervalMinutes * 60000);
  res.json(result);
});

// DELETE /schedule/:id — Remove a specific schedule
router.delete('/schedule/:id', (req, res) => {
  const result = scraper.removeSchedule(req.params.id);
  if (result.error) return res.status(404).json(result);
  res.json(result);
});

// DELETE /schedule — Clear all schedules
router.delete('/schedule', (req, res) => {
  scraper.clearAllSchedules();
  res.json({ message: 'All schedules cleared' });
});

// GET /schedule — Get all schedules
router.get('/schedule', (req, res) => {
  res.json(scraper.getSchedules());
});

module.exports = router;
