const winston = require('winston');
const path = require('path');
const fs = require('fs');

const isVercel = !!process.env.VERCEL;
const OUTPUT_DIR = process.env.OUTPUT_DIR || (isVercel ? '/tmp/web-scraper-output' : './output');
if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

const transports = [new winston.transports.Console()];

if (!isVercel) {
  transports.push(
    new winston.transports.File({
      filename: path.join(OUTPUT_DIR, 'scraper.log'),
      maxsize: 10 * 1024 * 1024,
      maxFiles: 3
    })
  );
}

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.printf(({ timestamp, level, message }) => {
      return `[${timestamp}] [${level.toUpperCase()}] ${message}`;
    })
  ),
  transports
});

module.exports = logger;
