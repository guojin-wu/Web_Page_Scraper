const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');
const logger = require('../utils/logger');
const { ensureDir } = require('../utils/helpers');

// ═══════════════════════════════════════════════════════════════════
// WEB SCRAPER SERVICE — General-purpose CSS-selector web extraction
// Enhanced with: dedup, cleaning, retry, rate-limit, UA rotation,
//   auto-selector, incremental, history, scheduling, proxy
// ═══════════════════════════════════════════════════════════════════

// ─── User-Agent pool ───
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Edg/123.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0',
];

class WebScraperService {
  constructor() {
    this.status = {
      status: 'idle',
      mode: null,
      current_page: 0,
      current_item: null,
      progress_percent: 0,
      total_scraped: 0,
      total_found: 0,
      started_at: null,
      errors: [],
      logs: []
    };
    this.cancelled = false;
    this.paused = false;
    this._pauseResolve = null;
    this.browser = null;
    this.page = null;
    this.config = null;
    this.outputDir = process.env.OUTPUT_DIR || (process.env.VERCEL ? '/tmp/web-scraper-output' : './output');
    this.outputFile = path.join(this.outputDir, 'scrape_export.json');
    this.progressFile = path.join(this.outputDir, 'web_progress.json');
    this.historyFile = path.join(this.outputDir, 'scrape_history.json');
    this.writeStream = null;
    this.firstItem = true;
    this._scrapedItems = [];
    this._seenHashes = new Set();   // dedup
    this._dupCount = 0;
    this._retryStats = { retried: 0, recovered: 0 };
    this._rateLimitDelay = 1000;
    this._schedules = new Map(); // id -> {timer, config, intervalMs, createdAt, nextRun, lastRun}
    this._scheduleIdCounter = 1;
  }

  // ─── Logging ───
  log(message, level = 'info') {
    logger[level](`[WebScraper] ${message}`);
    this.status.logs.push({ time: new Date().toISOString(), level, message });
    if (this.status.logs.length > 1000) this.status.logs = this.status.logs.slice(-500);
  }

  getStatus() {
    if (this.status.errors.length > 200) this.status.errors = this.status.errors.slice(-200);
    return {
      ...this.status,
      items: this._scrapedItems.slice(-200),
      duplicates: this._dupCount,
      retryStats: this._retryStats
    };
  }

  // ─── Execution control ───
  cancel() {
    this.cancelled = true;
    this.status.status = 'cancelled';
    this.log('Cancellation requested', 'warn');
    if (this.paused) this.resume();
  }

  pause() {
    if (this.status.status !== 'running') return;
    this.paused = true;
    this.status.status = 'paused';
    this.log('Scraping paused — safe to leave', 'warn');
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.status.status = 'running';
    this.log('Scraping resumed');
    if (this._pauseResolve) { this._pauseResolve(); this._pauseResolve = null; }
  }

  async _waitIfPaused() {
    while (this.paused) {
      await new Promise(resolve => {
        this._pauseResolve = resolve;
        if (!this.paused) resolve();
      });
    }
  }

  // ─── Write stream management ───
  _initWriteStream(flags = 'w') {
    const ws = fs.createWriteStream(this.outputFile, { flags });
    ws.on('error', (err) => {
      this.log(`CRITICAL: Write stream error — ${err.message}`, 'error');
      this.status.errors.push(`Write error: ${err.message}`);
    });
    return ws;
  }

  _writeItem(item) {
    if (!this.writeStream) return;
    const prefix = this.firstItem ? '  ' : ',\n  ';
    this.writeStream.write(prefix + JSON.stringify(item));
    this.firstItem = false;
  }

  // ─── Save / load progress ───
  _saveProgress(data) {
    try { fs.writeFileSync(this.progressFile, JSON.stringify(data, null, 2)); } catch (_) {}
  }

  _loadProgress() {
    try {
      if (fs.existsSync(this.progressFile)) return JSON.parse(fs.readFileSync(this.progressFile, 'utf8'));
    } catch (_) {}
    return {};
  }

  // ═══════════════════════════════════════
  // DATA CLEANING
  // ═══════════════════════════════════════
  _cleanText(text) {
    if (!text) return '';
    return text
      .replace(/<[^>]*>/g, '')                    // strip HTML tags
      .replace(/&nbsp;/gi, ' ')                   // HTML entities
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')                       // normalize whitespace
      .replace(/^\s+|\s+$/g, '')                   // trim
      .replace(/\n{3,}/g, '\n\n');                 // max 2 newlines
  }

  _cleanItem(item) {
    if (item.title) item.title = this._cleanText(item.title);
    if (item.excerpt) item.excerpt = this._cleanText(item.excerpt);
    if (item.detail) {
      if (item.detail.title) item.detail.title = this._cleanText(item.detail.title);
      if (item.detail.text) item.detail.text = this._cleanText(item.detail.text);
    }
    return item;
  }

  // ═══════════════════════════════════════
  // DATA DEDUPLICATION
  // ═══════════════════════════════════════
  _hashItem(item) {
    const key = (item.url || '') + '|' + (item.title || '');
    return crypto.createHash('md5').update(key).digest('hex');
  }

  _isDuplicate(item) {
    const hash = this._hashItem(item);
    if (this._seenHashes.has(hash)) {
      this._dupCount++;
      return true;
    }
    this._seenHashes.add(hash);
    return false;
  }

  // ═══════════════════════════════════════
  // AUTO-RETRY WITH BACKOFF
  // ═══════════════════════════════════════
  async _withRetry(fn, label = 'request', maxRetries = 3) {
    const cfg = this.config || {};
    const retries = cfg.maxRetries || maxRetries;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt === retries) throw err;
        this._retryStats.retried++;
        const backoff = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
        const jitter = Math.floor(Math.random() * backoff * 0.3);
        this.log(`Retry ${attempt}/${retries} for ${label} in ${backoff + jitter}ms: ${err.message}`, 'warn');
        await new Promise(r => setTimeout(r, backoff + jitter));
      }
    }
  }

  // ═══════════════════════════════════════
  // USER-AGENT ROTATION
  // ═══════════════════════════════════════
  _randomUA() {
    return UA_POOL[Math.floor(Math.random() * UA_POOL.length)];
  }

  // ═══════════════════════════════════════
  // BROWSER SETUP (with UA rotation + proxy)
  // ═══════════════════════════════════════
  async _initBrowser() {
    this.log('Launching browser...');
    const cfg = this.config || {};
    const launchOpts = {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    };

    // Proxy support
    if (cfg.proxyList && cfg.proxyList.length > 0) {
      const proxy = cfg.proxyList[Math.floor(Math.random() * cfg.proxyList.length)];
      launchOpts.proxy = { server: proxy };
      this.log(`Using proxy: ${proxy}`);
    }

    this.browser = await chromium.launch(launchOpts);
    const ua = cfg.rotateUA ? this._randomUA() : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    const context = await this.browser.newContext({ userAgent: ua });
    this.page = await context.newPage();
    this.page.setDefaultTimeout(30000);
    this.log(`Browser ready (UA: ${ua.slice(0, 50)}...)`);
  }

  async _closeBrowser() {
    if (this.browser) { await this.browser.close(); this.browser = null; this.page = null; }
  }

  // Rotate UA mid-session (for each detail page if enabled)
  async _rotateUA() {
    if (!this.config?.rotateUA || !this.page) return;
    const ua = this._randomUA();
    const context = this.page.context();
    // Playwright doesn't support changing UA mid-context, so we recreate
    // For simplicity, we just log the rotation — actual rotation happens per browser init
  }

  // ─── Optional login ───
  async _performLogin() {
    const cfg = this.config;
    if (!cfg.loginUrl || !cfg.authUser) return;

    this.log(`Logging in at ${cfg.loginUrl}`);
    await this.page.goto(cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    const userSel = cfg.userFieldSelector || 'input[type="text"], input[name="username"], input[name="email"]';
    const passSel = cfg.passFieldSelector || 'input[type="password"]';
    const submitSel = cfg.submitSelector || 'button[type="submit"], input[type="submit"]';

    try {
      await this.page.waitForSelector(userSel, { timeout: 10000 });
      await this.page.fill(userSel, cfg.authUser);
      await this.page.fill(passSel, cfg.authPass || '');

      await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}),
        this.page.click(submitSel)
      ]);

      await this.page.waitForTimeout(1500);
      this.log('Login submitted');
    } catch (err) {
      this.log(`Login warning: ${err.message}`, 'warn');
    }
  }

  // ═══════════════════════════════════════
  // AUTO SELECTOR DETECTION (heuristic)
  // ═══════════════════════════════════════
  async detectSelectors(url) {
    this.log(`Auto-detecting selectors for: ${url}`);
    let needsClose = false;
    if (!this.browser) {
      await this._initBrowser();
      needsClose = true;
    }

    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await this.page.waitForTimeout(2000);

      const result = await this.page.evaluate(() => {
        try {
          function safeQS(el, sel) { try { return sel ? el.querySelector(sel) : null; } catch(e) { return null; } }
          function safeQSA(el, sel) { try { return sel ? el.querySelectorAll(sel) : []; } catch(e) { return []; } }

          const pageDomain = location.hostname.replace(/^www\./, '');

          // Known ad / tracking domains to filter out
          const adDomains = ['taboola','outbrain','doubleclick','googlesyndication','adnxs',
            'criteo','amazon-adsystem','facebook.com/tr','scorecardresearch','quantserve',
            'moatads','adsrvr','pubmatic','openx','bidswitch','sharethrough','mgid',
            'revcontent','content.ad','zergnet','newsbreak','topchicdeals','abndaily',
            'cardcritics','nervebalancedaily','scoreblue','wallstpicks','invest.'];
          const adClassPatterns = /\b(ad[_-]?(?:slot|unit|banner|container|wrapper|widget|block|rail)|taboola|outbrain|sponsor|promo|commercial|dfp|gpt-ad|google-ad)\b/i;

          function isAdElement(el) {
            // Check element & ancestors for ad indicators
            let node = el;
            for (let depth = 0; depth < 4 && node && node !== document.body; depth++) {
              const cn = typeof node.className === 'string' ? node.className : (node.className?.baseVal || '');
              const id = node.id || '';
              if (adClassPatterns.test(cn) || adClassPatterns.test(id)) return true;
              if (node.getAttribute('data-module') === 'taboola' || node.getAttribute('data-widget-type')) return true;
              node = node.parentElement;
            }
            // Check if links point to ad domains
            const links = el.querySelectorAll('a[href]');
            if (links.length > 0) {
              let adLinkCount = 0;
              links.forEach(a => {
                const href = a.href || '';
                if (adDomains.some(d => href.includes(d))) adLinkCount++;
              });
              if (adLinkCount / links.length > 0.5) return true;
            }
            return false;
          }

          function isSameDomainLink(href) {
            try {
              const u = new URL(href, location.origin);
              return u.hostname.replace(/^www\./, '').includes(pageDomain) ||
                     pageDomain.includes(u.hostname.replace(/^www\./, ''));
            } catch(e) { return false; }
          }

          // ── Phase 1: Group elements by tag+class pattern ──
          const allElements = document.querySelectorAll('*');
          const tagClassMap = new Map();

          allElements.forEach(el => {
            if (['SCRIPT','STYLE','META','LINK','HEAD','HTML','BODY','NOSCRIPT','IFRAME','SVG','PATH','CIRCLE','RECT','LINE','POLYGON'].includes(el.tagName)) return;
            // Skip tiny / invisible elements
            if (el.offsetHeight < 20 || el.offsetWidth < 50) return;
            const cn = typeof el.className === 'string' ? el.className : (el.className?.baseVal || '');
            const classes = cn.split(/\s+/).filter(c => c && /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c) && !c.match(/^(js-|is-|has-|active|open|visible|hidden)/)).slice(0, 2);
            const key = el.tagName.toLowerCase() + (classes.length ? '.' + classes.join('.') : '');
            if (!tagClassMap.has(key)) tagClassMap.set(key, []);
            tagClassMap.get(key).push(el);
          });

          // ── Phase 2: Score each group of repeating elements ──
          const candidates = [];

          tagClassMap.forEach((elements, selector) => {
            if (elements.length < 3 || elements.length > 200) return;

            // Filter out ad elements
            const cleanElements = elements.filter(el => !isAdElement(el));
            if (cleanElements.length < 3) return;

            // Check parent structure (items should share a common parent region)
            const parents = new Set(cleanElements.map(el => el.parentElement));
            const topParent = [...parents].sort((a, b) => {
              const aCount = cleanElements.filter(el => el.parentElement === a).length;
              const bCount = cleanElements.filter(el => el.parentElement === b).length;
              return bCount - aCount;
            })[0];
            const sameParentCount = topParent ? cleanElements.filter(el => el.parentElement === topParent).length : 0;
            const parentRatio = sameParentCount / cleanElements.length;

            // Link quality: prefer same-domain links
            let sameDomainLinks = 0, totalLinks = 0;
            cleanElements.forEach(el => {
              const a = el.querySelector('a[href]');
              if (a && a.href) {
                totalLinks++;
                if (isSameDomainLink(a.href)) sameDomainLinks++;
              }
            });
            const linkRatio = totalLinks > 0 ? totalLinks / cleanElements.length : 0;
            const sameDomainRatio = totalLinks > 0 ? sameDomainLinks / totalLinks : 0;

            // Text quality: titles should be meaningful (5-200 chars)
            let meaningfulTitles = 0;
            cleanElements.forEach(el => {
              const heading = el.querySelector('h1, h2, h3, h4, h5, h6, [class*="title"], [class*="headline"]');
              const textSrc = heading || el.querySelector('a');
              if (textSrc) {
                const txt = textSrc.textContent.trim();
                if (txt.length >= 5 && txt.length <= 200) meaningfulTitles++;
              }
            });
            const titleQuality = meaningfulTitles / cleanElements.length;

            // Semantic bonus: articles, cards, list-items
            let semanticBonus = 1;
            const selLower = selector.toLowerCase();
            if (selLower.includes('article') || selLower.includes('card') || selLower.includes('post') ||
                selLower.includes('story') || selLower.includes('item') || selLower.includes('entry') ||
                selLower.includes('news') || selLower.includes('result') || selLower.includes('feed')) {
              semanticBonus = 2;
            }
            // Penalty for generic tags without classes
            if (!selector.includes('.') && ['div','span','li','a','p'].includes(selector)) {
              semanticBonus = 0.3;
            }

            // Main content area bonus: prefer items inside main/article/section, not in sidebar/footer
            let inMainContent = 0;
            cleanElements.forEach(el => {
              let node = el.parentElement;
              let mainScore = 0;
              while (node && node !== document.body) {
                const tag = node.tagName.toLowerCase();
                const cls = (typeof node.className === 'string' ? node.className : '').toLowerCase();
                const id = (node.id || '').toLowerCase();
                if (tag === 'main' || tag === 'article' || cls.includes('main-content') || cls.includes('content-area') || id === 'main' || id === 'content') mainScore++;
                if (tag === 'aside' || cls.includes('sidebar') || cls.includes('widget') || id.includes('sidebar')) mainScore--;
                if (tag === 'footer' || cls.includes('footer')) mainScore--;
                node = node.parentElement;
              }
              if (mainScore >= 0) inMainContent++;
            });
            const mainContentRatio = inMainContent / cleanElements.length;

            // Composite score
            const score = cleanElements.length
              * (parentRatio * 0.5 + 0.5)        // parent grouping
              * (linkRatio + 0.3)                  // has links
              * (sameDomainRatio * 2 + 0.5)        // same-domain links (heavily weighted)
              * (titleQuality + 0.3)               // meaningful titles
              * semanticBonus                      // semantic class names
              * (mainContentRatio + 0.5);           // in main content area

            candidates.push({
              selector,
              elements: cleanElements,
              score,
              linkRatio,
              sameDomainRatio,
              titleQuality,
              semanticBonus,
              parentRatio
            });
          });

          // Sort by score
          candidates.sort((a, b) => b.score - a.score);

          let bestContainer = candidates[0] || null;

          // ── Phase 3: Fallback to semantic elements ──
          if (!bestContainer || bestContainer.elements.length < 3) {
            const fallbacks = ['article', '.post', '.story', '.card', '.item', '.entry', 'li', 'tr'];
            for (const fb of fallbacks) {
              const els = Array.from(document.querySelectorAll(fb)).filter(el => !isAdElement(el));
              if (els.length >= 3) {
                bestContainer = { selector: fb, elements: els, score: 5, linkRatio: 0.5, titleQuality: 0.5 };
                break;
              }
            }
          }

          if (!bestContainer) return { error: 'No repeating content pattern found. Try entering selectors manually.' };

          // ── Phase 4: Detect title & link selectors from the best container ──
          const sampleEls = bestContainer.elements.slice(0, 5);

          // Title: find the best heading/title element that appears consistently
          let titleSelector = '';
          const titleCandidates = ['h1','h2','h3','h4','h5','h6',
            '[class*="title"]','[class*="headline"]','[class*="heading"]',
            '.name','.entry-title','.post-title','.story-title',
            'a'];
          for (const ts of titleCandidates) {
            let matches = 0;
            sampleEls.forEach(el => {
              const found = safeQS(el, ts);
              if (found) {
                const txt = found.textContent.trim();
                if (txt.length >= 3 && txt.length <= 300) matches++;
              }
            });
            if (matches >= Math.ceil(sampleEls.length * 0.6)) {
              titleSelector = ts;
              break;
            }
          }

          // Link: prefer same-domain links
          let linkSelector = '';
          const sampleLink = safeQS(sampleEls[0], 'a[href]');
          if (sampleLink) {
            if (titleSelector && safeQS(sampleEls[0], titleSelector)?.tagName === 'A') {
              linkSelector = titleSelector;
            } else {
              linkSelector = 'a[href]';
            }
          }

          // Author: detect author/byline element
          let authorSelector = '';
          const authorCandidates = ['.author', '.byline', '[rel="author"]', '[itemprop="author"]',
            '[class*="author"]', '[class*="byline"]', '.writer', '.contributor',
            '.post-author', '.entry-author', '.meta-author'];
          for (const as of authorCandidates) {
            let matches = 0;
            sampleEls.forEach(el => {
              const found = safeQS(el, as);
              if (found && found.textContent.trim().length >= 2 && found.textContent.trim().length <= 100) matches++;
            });
            if (matches >= Math.ceil(sampleEls.length * 0.4)) {
              authorSelector = as;
              break;
            }
          }

          // Date/time: detect date element
          let dateSelector = '';
          const dateCandidates = ['time', '[datetime]', '[itemprop="datePublished"]',
            '.date', '.time', '.timestamp', '.published', '.post-date', '.entry-date',
            '[class*="date"]', '[class*="time"]', '.meta time', '.age'];
          for (const ds of dateCandidates) {
            let matches = 0;
            sampleEls.forEach(el => {
              const found = safeQS(el, ds);
              if (found) matches++;
            });
            if (matches >= Math.ceil(sampleEls.length * 0.4)) {
              dateSelector = ds;
              break;
            }
          }

          // Image: detect image element
          let imageSelector = '';
          const imgCandidates = ['img[src]', 'img[data-src]', 'img[data-lazy-src]',
            'picture img', '[class*="thumb"] img', '[class*="image"] img',
            '.post-image img', '.entry-image img', 'figure img'];
          for (const is of imgCandidates) {
            let matches = 0;
            sampleEls.forEach(el => {
              const found = safeQS(el, is);
              if (found) matches++;
            });
            if (matches >= Math.ceil(sampleEls.length * 0.4)) {
              imageSelector = is;
              break;
            }
          }

          // Pagination
          let paginationSelector = '';
          for (const ps of ['a[rel="next"]', '.pagination .next a', '.pagination a.next',
            'a.next-page', 'a[aria-label="Next"]', 'li.next a', '.pager .next a', 'a.next',
            'nav[aria-label="pagination"] a:last-child', '.load-more', 'button.load-more']) {
            if (safeQS(document, ps)) { paginationSelector = ps; break; }
          }

          // Content selector for detail pages
          let contentSelector = '';
          for (const cs of ['article', 'main', '.content', '.post-content', '.entry-content', '.article-body',
            '.story-body', '#content', '.body-text', '[itemprop="articleBody"]']) {
            if (safeQS(document, cs)) { contentSelector = cs; break; }
          }

          return {
            itemSelector: bestContainer.selector,
            titleSelector: titleSelector || 'h2, h3, .title',
            linkSelector: linkSelector || 'a[href]',
            authorSelector,
            dateSelector,
            imageSelector,
            paginationSelector,
            contentSelector: contentSelector || 'article, main, .content',
            itemCount: bestContainer.elements.length,
            confidence: Math.min(bestContainer.score / 50, 1).toFixed(2),
            sampleTitles: bestContainer.elements.slice(0, 3).map(el => {
              const t = safeQS(el, titleSelector);
              return t ? t.textContent.trim().slice(0, 80) : el.textContent.trim().slice(0, 80);
            }),
            _debug: {
              totalCandidates: candidates.length,
              topScores: candidates.slice(0, 3).map(c => ({
                sel: c.selector,
                count: c.elements.length,
                score: c.score.toFixed(1),
                sameDomain: (c.sameDomainRatio * 100).toFixed(0) + '%',
                titleQ: (c.titleQuality * 100).toFixed(0) + '%'
              }))
            }
          };
        } catch (err) {
          return { error: 'Detection failed: ' + err.message };
        }
      });

      this.log(`Auto-detect result: ${JSON.stringify(result).slice(0, 200)}`);
      return result;
    } catch (err) {
      this.log(`Auto-detect error: ${err.message}`, 'error');
      return { error: err.message };
    } finally {
      if (needsClose) await this._closeBrowser();
    }
  }

  // ═══════════════════════════════════════
  // INCREMENTAL SCRAPING
  // ═══════════════════════════════════════
  _loadPreviousUrls() {
    try {
      if (fs.existsSync(this.outputFile)) {
        const raw = fs.readFileSync(this.outputFile, 'utf8');
        const data = JSON.parse(raw);
        return new Set(data.map(item => item.url || item.source_url).filter(Boolean));
      }
    } catch (_) {}
    return new Set();
  }

  // ═══════════════════════════════════════
  // HISTORY
  // ═══════════════════════════════════════
  _saveHistory(entry) {
    let history = [];
    try {
      if (fs.existsSync(this.historyFile)) {
        history = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      }
    } catch (_) {}
    history.push(entry);
    // Keep last 50 runs
    if (history.length > 50) history = history.slice(-50);
    try { fs.writeFileSync(this.historyFile, JSON.stringify(history, null, 2)); } catch (_) {}
  }

  getHistory() {
    try {
      if (fs.existsSync(this.historyFile)) {
        return JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      }
    } catch (_) {}
    return [];
  }

  // ═══════════════════════════════════════
  // SCHEDULING
  // ═══════════════════════════════════════
  addSchedule(config, intervalMs) {
    const id = String(this._scheduleIdCounter++);
    const now = Date.now();
    const entry = {
      id,
      config,
      intervalMs,
      createdAt: new Date(now).toISOString(),
      nextRun: new Date(now + intervalMs).toISOString(),
      lastRun: null,
      status: 'active',
      timer: null
    };
    entry.timer = setInterval(() => {
      if (this.status.status !== 'running') {
        this.log(`Scheduled scrape #${id} triggered: ${config.baseUrl}`);
        entry.lastRun = new Date().toISOString();
        entry.nextRun = new Date(Date.now() + intervalMs).toISOString();
        this.start(config).catch(err => {
          this.log(`Scheduled scrape #${id} error: ${err.message}`, 'error');
        });
      } else {
        this.log(`Scheduled scrape #${id} skipped: scraper busy`, 'warn');
      }
    }, intervalMs);
    this._schedules.set(id, entry);
    this.log(`Schedule #${id} added: ${config.baseUrl} every ${(intervalMs / 60000).toFixed(0)}min`);
    return { id, message: 'Schedule created', intervalMs };
  }

  removeSchedule(id) {
    const entry = this._schedules.get(id);
    if (!entry) return { error: 'Schedule not found' };
    if (entry.timer) clearInterval(entry.timer);
    this._schedules.delete(id);
    this.log(`Schedule #${id} removed`);
    return { message: 'Schedule removed', id };
  }

  getSchedules() {
    const list = [];
    for (const [id, entry] of this._schedules) {
      list.push({
        id: entry.id,
        url: entry.config.baseUrl,
        intervalMs: entry.intervalMs,
        createdAt: entry.createdAt,
        nextRun: entry.nextRun,
        lastRun: entry.lastRun,
        status: entry.status,
        selectors: {
          item: entry.config.itemSelector,
          title: entry.config.titleSelector,
          link: entry.config.linkSelector,
          pagination: entry.config.paginationSelector
        }
      });
    }
    return list;
  }

  clearAllSchedules() {
    for (const [id, entry] of this._schedules) {
      if (entry.timer) clearInterval(entry.timer);
    }
    this._schedules.clear();
    this.log('All schedules cleared');
  }

  // ═══ MAIN ENTRY ═══
  async start(config) {
    if (this.status.status === 'running') throw new Error('Scraper is already running');

    this.config = config;
    this.cancelled = false;
    this.paused = false;
    this._pauseResolve = null;
    this.firstItem = true;
    this._scrapedItems = [];
    this._seenHashes = new Set();
    this._dupCount = 0;
    this._retryStats = { retried: 0, recovered: 0 };
    this._rateLimitDelay = config.delay || 1000;

    this.status = {
      status: 'running',
      mode: config.mode || 'full',
      current_page: 0,
      current_item: null,
      progress_percent: 0,
      total_scraped: 0,
      total_found: 0,
      started_at: new Date().toISOString(),
      errors: [],
      logs: []
    };

    ensureDir(this.outputDir);
    const startTime = Date.now();

    try {
      await this._initBrowser();
      await this._performLogin();

      if (config.mode === 'test') await this._runTest();
      else await this._runFull();

      if (!this.cancelled) {
        this.status.status = 'completed';
        this.status.progress_percent = 100;
        this.log('Scraping completed successfully');
        this._saveProgress({ completed: true, total: this.status.total_scraped, timestamp: new Date().toISOString() });
      }
    } catch (err) {
      this.status.status = 'error';
      this.status.errors.push(err.message);
      this.log(`Fatal error: ${err.message}`, 'error');
    } finally {
      if (this.writeStream) { this.writeStream.write('\n]'); this.writeStream.end(); this.writeStream = null; }
      await this._closeBrowser();

      // Save history entry (with items for detail view)
      this._saveHistory({
        timestamp: new Date().toISOString(),
        url: config.baseUrl,
        mode: config.mode,
        status: this.status.status,
        duration: Date.now() - startTime,
        totalScraped: this.status.total_scraped,
        totalFound: this.status.total_found,
        errors: this.status.errors.length,
        duplicates: this._dupCount,
        retries: this._retryStats.retried,
        items: this._scrapedItems.slice(0, 200).map(it => ({ title: it.title, url: it.url, error: !!it.error }))
      });
    }
  }

  // ─── Extract list items from current page ───
  async _extractItems() {
    const cfg = this.config;
    return await this.page.evaluate((c) => {
      const pageDomain = location.hostname.replace(/^www\./, '');
      const adDomains = ['taboola','outbrain','doubleclick','googlesyndication','adnxs',
        'criteo','amazon-adsystem','scorecardresearch','mgid','revcontent','content.ad',
        'zergnet','topchicdeals','abndaily','cardcritics','nervebalancedaily','scoreblue','wallstpicks','invest.'];

      function isAdLink(href) {
        if (!href) return false;
        return adDomains.some(d => href.includes(d));
      }

      function isSameDomain(href) {
        try {
          const u = new URL(href, location.origin);
          const h = u.hostname.replace(/^www\./, '');
          return h.includes(pageDomain) || pageDomain.includes(h);
        } catch(e) { return false; }
      }

      const items = [];
      let containers;
      try {
        containers = document.querySelectorAll(c.itemSelector || 'article');
      } catch(e) { return []; }

      containers.forEach((el, i) => {
        const item = { _index: i };

        // Title
        if (c.titleSelector) {
          try {
            const t = el.querySelector(c.titleSelector);
            if (t) item.title = t.textContent.trim();
          } catch(e) {}
        }

        // Link
        if (c.linkSelector) {
          try {
            const a = el.querySelector(c.linkSelector);
            if (a) {
              const href = a.href || a.getAttribute('href');
              // Skip known ad links
              if (isAdLink(href)) return;
              item.url = href;
              if (!item.title && a.textContent) item.title = a.textContent.trim();
            }
          } catch(e) {}
        }

        // Author
        if (c.authorSelector) {
          try {
            const auth = el.querySelector(c.authorSelector);
            if (auth) item.author = auth.textContent.trim();
          } catch(e) {}
        }

        // Date: use explicit selector or fallback to common patterns
        const dateSel = c.dateSelector || 'time, [datetime], .date, .timestamp';
        try {
          const timeEl = el.querySelector(dateSel);
          if (timeEl) item.date = timeEl.getAttribute('datetime') || timeEl.textContent.trim();
        } catch(e) {}

        // Image: use explicit selector or fallback
        const imgSel = c.imageSelector || 'img[src]';
        try {
          const img = el.querySelector(imgSel);
          if (img) item.image = img.src || img.getAttribute('data-src') || img.getAttribute('data-lazy-src');
        } catch(e) {}

        // Inline content preview
        const txt = el.textContent.trim();
        if (txt.length > 0) item.excerpt = txt.slice(0, 300);

        if (item.title || item.url || item.excerpt) items.push(item);
      });

      return items;
    }, { itemSelector: cfg.itemSelector, titleSelector: cfg.titleSelector, linkSelector: cfg.linkSelector, authorSelector: cfg.authorSelector, dateSelector: cfg.dateSelector, imageSelector: cfg.imageSelector });
  }

  // ─── Scrape a detail page (with retry) ───
  async _scrapeDetail(url) {
    const cfg = this.config;
    return await this._withRetry(async () => {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      // If user specified an author selector, wait for it to appear (JS-rendered pages)
      if (cfg.authorSelector) {
        try {
          await this.page.waitForSelector(cfg.authorSelector, { timeout: 5000 });
        } catch (_) {} // don't fail if not found
      }
      await this.page.waitForTimeout(1000);

      const result = await this.page.evaluate((opts) => {
        const selectors = (opts.contentSel || 'article, main, .content, .post-content, .entry-content, #content')
          .split(',').map(s => s.trim());

        let bestEl = null;
        for (const s of selectors) {
          try {
            const el = document.querySelector(s);
            if (el && el.textContent.trim().length > 50) { bestEl = el; break; }
          } catch(e) {}
        }
        if (!bestEl) bestEl = document.body;

        const clone = bestEl.cloneNode(true);
        clone.querySelectorAll('script, style, nav, header, footer, .sidebar, .comments, .ad').forEach(e => e.remove());

        const images = [];
        clone.querySelectorAll('img[src]').forEach(img => {
          images.push({ src: img.src, alt: img.alt || '' });
        });

        const files = [];
        document.querySelectorAll('a[href]').forEach(a => {
          if (/\.(pdf|doc|docx|xls|xlsx|csv|zip|rar|pptx?)$/i.test(a.href)) {
            files.push({ url: a.href, name: a.textContent.trim() || a.href.split('/').pop() });
          }
        });

        // Extract author from detail page
        // Strategy: if item title is known, find the section containing that title first,
        // then look for author WITHIN that section (handles multi-post pages like live-updates)
        let author = '';
        const authorFallbacks = ['.author', '.byline', '[rel="author"]', '[itemprop="author"]',
          '[class*="author"]', '[class*="byline"]', '.writer', '.contributor',
          'span[class*="byline"]', 'a[class*="author"]', 'p.byline', '.article-author',
          '[class*="footer"] a', '.post-author a'];
        const authorSelectors = opts.authorSel
          ? [opts.authorSel, ...authorFallbacks]
          : authorFallbacks;

        function extractAuthorFrom(scope) {
          for (const as of authorSelectors) {
            try {
              const els = scope.querySelectorAll(as);
              for (const el of els) {
                const txt = el.textContent.trim()
                  .replace(/^by\s+/i, '')
                  .replace(/[,;:\s]+$/g, '')
                  .replace(/\s+/g, ' ');
                if (txt.length >= 2 && txt.length <= 80 && !txt.includes('<')) {
                  return txt;
                }
              }
            } catch(e) {}
          }
          return '';
        }

        // Try to find the specific post section by matching the item title
        if (opts.itemTitle) {
          const titleNorm = opts.itemTitle.toLowerCase().slice(0, 50);
          // Look for all post/section containers on the page
          const postSelectors = ['section', 'article', '[class*="post"]', '[class*="update"]', '[class*="entry"]', 'li'];
          for (const ps of postSelectors) {
            try {
              const sections = document.querySelectorAll(ps);
              for (const sec of sections) {
                const secText = (sec.querySelector('h1,h2,h3,h4,h5,h6')?.textContent || sec.textContent || '').toLowerCase();
                if (secText.includes(titleNorm.slice(0, 30))) {
                  author = extractAuthorFrom(sec);
                  if (author) break;
                }
              }
            } catch(e) {}
            if (author) break;
          }
        }

        // Fallback: search the whole page (works for single-article pages)
        if (!author) {
          author = extractAuthorFrom(document);
        }

        // Last resort: scan for "By [Name]" text pattern
        if (!author) {
          try {
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
              const txt = walker.currentNode.textContent.trim();
              const match = txt.match(/^By\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})$/);
              if (match && match[1].length >= 3 && match[1].length <= 60) {
                author = match[1];
                break;
              }
            }
          } catch(e) {}
        }

        // Extract date from detail page
        let date = '';
        const dateFallbacks = ['time[datetime]', '[itemprop="datePublished"]', 'time',
          '.date', '.timestamp', '.published', '[class*="date"]', '[class*="time"]',
          'span[class*="date"]', '.article-date', '.post-date'];
        const dateSelectors = opts.dateSel
          ? [opts.dateSel, ...dateFallbacks]
          : dateFallbacks;
        for (const ds of dateSelectors) {
          try {
            const el = document.querySelector(ds);
            if (el) {
              date = el.getAttribute('datetime') || el.textContent.trim();
              break;
            }
          } catch(e) {}
        }

        return {
          title: document.title,
          author,
          date,
          html: clone.innerHTML.slice(0, 50000),
          text: clone.textContent.replace(/\s+/g, ' ').trim().slice(0, 20000),
          images,
          files,
          meta: {
            description: document.querySelector('meta[name="description"]')?.content || '',
            canonical: document.querySelector('link[rel="canonical"]')?.href || '',
            og_title: document.querySelector('meta[property="og:title"]')?.content || ''
          }
        };
      }, { contentSel: cfg.contentSelector, authorSel: cfg.authorSelector, dateSel: cfg.dateSelector, itemTitle: this._currentItemTitle || '' });

      return { ...result, source_url: url, scraped_at: new Date().toISOString() };
    }, url).catch(err => {
      this.log(`Detail page error (${url}): ${err.message}`, 'warn');
      return { error: err.message, source_url: url, scraped_at: new Date().toISOString() };
    });
  }

  // ─── Find next page URL ───
  async _findNextPage(currentUrl) {
    const cfg = this.config;
    const selStr = cfg.paginationSelector || 'a[rel="next"], .pagination .next a, a.next-page, a[aria-label="Next"]';

    return await this.page.evaluate((sel, curUrl) => {
      const selectors = sel.split(',').map(s => s.trim());
      for (const s of selectors) {
        try {
          const el = document.querySelector(s);
          if (el && el.href && el.href !== curUrl) return el.href;
        } catch (_) {}
      }
      return null;
    }, selStr, currentUrl);
  }

  // ═══ TEST MODE — single page, no pagination ═══
  async _runTest() {
    this.log(`TEST MODE: ${this.config.baseUrl}`);
    await this._withRetry(async () => {
      await this.page.goto(this.config.baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }, 'test page load');
    await this.page.waitForTimeout(1500);

    const items = await this._extractItems();
    this.log(`Found ${items.length} items on page`);
    this.status.total_found = items.length;

    // Load previous URLs for incremental mode
    const previousUrls = this.config.incremental ? this._loadPreviousUrls() : new Set();

    const results = [];
    for (let i = 0; i < items.length; i++) {
      if (this.cancelled) break;
      let item = items[i];
      this.status.current_item = item.title || item.url || `Item ${i + 1}`;
      this.status.progress_percent = ((i + 1) / items.length) * 100;

      // Dedup
      if (this.config.dedup && this._isDuplicate(item)) {
        this.log(`Duplicate skipped: ${item.title || item.url}`, 'warn');
        continue;
      }

      // Incremental: skip if already scraped
      if (this.config.incremental && previousUrls.has(item.url)) {
        this.log(`Incremental skip: ${item.title || item.url}`);
        continue;
      }

      // Clean
      item = this._cleanItem(item);

      let result = { ...item };
      if (item.url && item.url !== this.config.baseUrl) {
        this.log(`Scraping: ${item.title || item.url}`);
        this._currentItemTitle = item.title || '';
        const detail = await this._scrapeDetail(item.url);
        result.detail = this._cleanItem(detail);
        // Bubble up author/date from detail page if not set from list page
        if (!result.author && detail.author) result.author = detail.author;
        if (!result.date && detail.date) result.date = detail.date;
        results.push(result);
        await this.page.goto(this.config.baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await this.page.waitForTimeout(500);
      } else {
        results.push(result);
      }
      this.status.total_scraped = results.length;
      this._scrapedItems.push({ title: item.title || '', url: item.url || '', author: result.author || '', date: result.date || '', error: !!result.detail?.error });
      await this._delay(this._rateLimitDelay);
    }

    const testFile = path.join(this.outputDir, 'test_output.json');
    fs.writeFileSync(testFile, JSON.stringify(results, null, 2));
    this.log(`Test complete: ${results.length} items saved to test_output.json`);
  }

  // ═══ FULL MODE — multi-page crawl ═══
  async _runFull() {
    const MAX_PAGES = this.config.maxPages > 0 ? this.config.maxPages : 200;
    this.log(`FULL MODE: maxPages=${MAX_PAGES}, delay=${this._rateLimitDelay}ms`);

    // Init write stream
    this.writeStream = this._initWriteStream('w');
    this.writeStream.write('[\n');
    this.firstItem = true;

    // Load previous URLs for incremental mode
    const previousUrls = this.config.incremental ? this._loadPreviousUrls() : new Set();
    if (this.config.incremental && previousUrls.size > 0) {
      this.log(`Incremental mode: ${previousUrls.size} previously scraped URLs loaded`);
    }

    let currentUrl = this.config.baseUrl;
    let pageNum = 0;
    const visitedUrls = new Set();
    let totalItems = 0;
    let skippedItems = 0;

    while (currentUrl && pageNum < MAX_PAGES && !this.cancelled) {
      // Loop detection
      if (visitedUrls.has(currentUrl)) {
        this.log('Pagination loop detected — stopping', 'warn');
        break;
      }
      visitedUrls.add(currentUrl);

      pageNum++;
      this.status.current_page = pageNum;
      this.log(`Page ${pageNum}: ${currentUrl}`);

      await this._waitIfPaused();
      if (this.cancelled) break;

      // Navigate with retry
      try {
        await this._withRetry(async () => {
          await this.page.goto(currentUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        }, `page ${pageNum}`);
        await this.page.waitForTimeout(1000);
      } catch (err) {
        this.log(`Navigation error: ${err.message}`, 'error');
        this.status.errors.push(`Page ${pageNum}: ${err.message}`);
        break;
      }

      // Extract items
      const items = await this._extractItems();
      this.log(`Page ${pageNum}: ${items.length} items found`);

      if (items.length === 0) {
        this.log('No items found — stopping');
        break;
      }

      totalItems += items.length;
      this.status.total_found = totalItems;

      // Scrape each item's detail page
      const listPageUrl = currentUrl;
      for (let i = 0; i < items.length; i++) {
        if (this.cancelled) break;
        await this._waitIfPaused();

        let item = items[i];
        this.status.current_item = item.title || item.url || `Item ${i + 1}`;

        // Dedup
        if (this.config.dedup && this._isDuplicate(item)) {
          this.log(`Duplicate skipped: ${item.title || item.url}`, 'warn');
          continue;
        }

        // Incremental: skip
        if (this.config.incremental && previousUrls.has(item.url)) {
          skippedItems++;
          continue;
        }

        // Clean
        item = this._cleanItem(item);

        let result = { ...item, page: pageNum };
        delete result._index;

        if (item.url && item.url !== listPageUrl) {
          this._currentItemTitle = item.title || '';
          const detail = await this._scrapeDetail(item.url);
          result.detail = this._cleanItem(detail);

          // Bubble up author/date from detail page if not already set from list page
          if (!result.author && detail.author) result.author = detail.author;
          if (!result.date && detail.date) result.date = detail.date;

          try {
            await this.page.goto(listPageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await this.page.waitForTimeout(500);
          } catch (_) {}
        }

        this._writeItem(result);
        this.status.total_scraped++;
        this._scrapedItems.push({ title: item.title || '', url: item.url || '', author: result.author || '', date: result.date || '', error: !!result.detail?.error });
        this.status.progress_percent = Math.min((pageNum / MAX_PAGES) * 100, 99);

        // Rate limiting
        await this._delay(this._rateLimitDelay);
      }

      // Save progress
      this._saveProgress({
        lastPage: pageNum,
        totalScraped: this.status.total_scraped,
        lastUrl: listPageUrl,
        skipped: skippedItems,
        timestamp: new Date().toISOString()
      });

      // Find next page
      try {
        await this.page.goto(listPageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await this.page.waitForTimeout(1000);
        const nextUrl = await this._findNextPage(listPageUrl);
        if (nextUrl) {
          this.log(`Next → ${nextUrl}`);
          currentUrl = nextUrl;
        } else {
          this.log('No next page — finished');
          currentUrl = null;
        }
      } catch (_) {
        currentUrl = null;
      }
    }

    if (skippedItems > 0) {
      this.log(`Incremental: ${skippedItems} items skipped (already scraped)`);
    }
    this.log(`Full crawl done: ${this.status.total_scraped} items across ${pageNum} pages`);
  }

  // ─── Configurable delay (with rate limiting) ───
  async _delay(ms) {
    const jitter = Math.floor(ms * 0.3 * Math.random());
    await new Promise(r => setTimeout(r, ms + jitter));
  }

  // ─── Export helpers ───
  getExportData() {
    const outputDir = this.outputDir;
    const exportFile = path.join(outputDir, 'scrape_export.json');
    const testFile = path.join(outputDir, 'test_output.json');
    const file = fs.existsSync(exportFile) ? exportFile : (fs.existsSync(testFile) ? testFile : null);
    if (!file) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  exportCSV() {
    const data = this.getExportData();
    if (!data || !data.length) return null;

    // Flatten for CSV
    const rows = data.map(item => ({
      title: item.title || '',
      author: item.author || '',
      date: item.date || '',
      url: item.url || item.detail?.source_url || '',
      image: item.image || '',
      excerpt: (item.excerpt || '').replace(/"/g, '""').slice(0, 500),
      page: item.page || '',
      detail_title: item.detail?.title || '',
      detail_text: (item.detail?.text || '').replace(/"/g, '""').slice(0, 1000),
      images: (item.detail?.images || []).length,
      files: (item.detail?.files || []).length,
      error: item.detail?.error || ''
    }));

    const headers = Object.keys(rows[0]);
    const csv = [
      headers.join(','),
      ...rows.map(r => headers.map(h => `"${(r[h] ?? '').toString().replace(/"/g, '""')}"`).join(','))
    ].join('\n');

    const csvFile = path.join(this.outputDir, 'scrape_export.csv');
    fs.writeFileSync(csvFile, csv, 'utf8');
    return csvFile;
  }

  // ─── Clear progress + output ───
  clearProgress() {
    try { if (fs.existsSync(this.outputFile)) fs.unlinkSync(this.outputFile); } catch (_) {}
    try { if (fs.existsSync(this.progressFile)) fs.unlinkSync(this.progressFile); } catch (_) {}
    const testFile = path.join(this.outputDir, 'test_output.json');
    try { if (fs.existsSync(testFile)) fs.unlinkSync(testFile); } catch (_) {}
    const csvFile = path.join(this.outputDir, 'scrape_export.csv');
    try { if (fs.existsSync(csvFile)) fs.unlinkSync(csvFile); } catch (_) {}

    this.status = {
      status: 'idle', mode: null, current_page: 0, current_item: null,
      progress_percent: 0, total_scraped: 0, total_found: 0,
      started_at: null, errors: [], logs: []
    };
    this._scrapedItems = [];
    this._seenHashes = new Set();
    this._dupCount = 0;
    this.log('Progress and output cleared');
  }
}

module.exports = new WebScraperService();
