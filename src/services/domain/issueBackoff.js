const log = require('../../lib/log');

// In-memory backoff for certbot runs that failed (a first certificate or a
// renewal). Without it a domain whose DNS has moved away fails a Let's Encrypt
// validation every 15-minute cycle until its certificate is removed 30 days
// after expiry. Resets on process restart.
// Maps domain -> { failures: number, lastFailed: number (epoch ms) }
const cache = new Map();

const HOUR_MS = 60 * 60 * 1000;

// Backoff after failure 1: 1h, 2: 6h, 3 and on: 24h. Renewals start 30 days
// before expiry, so even the longest wait leaves plenty of retries.
const COOLDOWNS_MS = [HOUR_MS, 6 * HOUR_MS];
const MAX_COOLDOWN_MS = 24 * HOUR_MS;

function getCooldownMs(failures) {
  if (failures <= 0) return 0;
  if (failures <= COOLDOWNS_MS.length) return COOLDOWNS_MS[failures - 1];
  return MAX_COOLDOWN_MS;
}

function shouldTry(domain, now = Date.now()) {
  const entry = cache.get(domain);
  if (!entry) return true;
  return (now - entry.lastFailed) >= getCooldownMs(entry.failures);
}

function recordFailure(domain, now = Date.now()) {
  const entry = cache.get(domain) || { failures: 0, lastFailed: 0 };
  entry.failures += 1;
  entry.lastFailed = now;
  cache.set(domain, entry);

  if (entry.failures <= 3 || entry.failures % 10 === 0) {
    const hours = Math.round(getCooldownMs(entry.failures) / HOUR_MS);
    log.info(`Certificate for ${domain} failed ${entry.failures} times, next try in ${hours}h`);
  }
}

function recordSuccess(domain) {
  cache.delete(domain);
}

function getCacheSize() {
  return cache.size;
}

module.exports = {
  getCooldownMs,
  shouldTry,
  recordFailure,
  recordSuccess,
  getCacheSize,
};
