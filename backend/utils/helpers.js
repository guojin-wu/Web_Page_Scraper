const fs = require('fs');
const path = require('path');

/**
 * Random delay between min and max ms
 */
function randomDelay(min = 300, max = 800) {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry wrapper with exponential backoff
 */
async function withRetry(fn, retries = 3, label = 'operation') {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) throw err;
      const wait = attempt * 1500;
      console.warn(`[RETRY] ${label} failed (attempt ${attempt}/${retries}): ${err.message}. Waiting ${wait}ms...`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

/**
 * Load progress from file
 */
function loadProgress(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data);
    }
  } catch (e) {}
  return { scrapedIds: [], lastPage: 1 };
}

/**
 * Save progress to file
 */
function saveProgress(filePath, progress) {
  fs.writeFileSync(filePath, JSON.stringify(progress, null, 2));
}

/**
 * Ensure directory exists
 */
function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

module.exports = { randomDelay, withRetry, loadProgress, saveProgress, ensureDir };
