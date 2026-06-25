const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/auth');
const scraperRoutes = require('./routes/scraper');

const app = express();
const PORT = process.env.PORT || 3001;
const distDir = path.join(__dirname, '../dist');
const frontendDir = fs.existsSync(distDir) ? distDir : path.join(__dirname, '../frontend');

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(frontendDir, { index: false }));

app.use('/auth', authRoutes);
app.use('/api/scraper', scraperRoutes);

app.get('/scraper.html', (req, res) => {
  res.redirect(302, '/app/');
});

app.get('/app/', (req, res) => {
  res.sendFile(path.join(frontendDir, 'index.html'));
});

app.get('/app', (req, res) => {
  res.redirect(302, '/app/');
});

app.get(['/demo', '/demo/'], (req, res) => {
  res.sendFile(path.join(frontendDir, 'demo/index.html'));
});

app.get(['/', '/web-scraper-showcase.html'], (req, res) => {
  res.sendFile(path.join(frontendDir, 'web-scraper-showcase.html'));
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', project: 'web-page-scraper', timestamp: new Date().toISOString() });
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Web Scraper running on http://localhost:${PORT}`);
  });
}

module.exports = app;
