/**
 * How long to leave a domain alone after the certificate authority refused or
 * failed a request for it.
 *
 * Every request for a domain that cannot be validated is a failed order on the
 * account, and an authority stops serving an account that keeps asking. A
 * failed domain is asked for again after COOLDOWNS_MS[n - 1] for its n-th
 * failure in a row, then every MAX_COOLDOWN_MS. A success forgets the domain.
 *
 * Held in memory: a restart allows one request per domain at once.
 */
const HOUR_MS = 60 * 60 * 1000;
const COOLDOWNS_MS = [1, 2, 4, 8, 16].map((hours) => hours * HOUR_MS);
const MAX_COOLDOWN_MS = 24 * HOUR_MS;

/**
 * @param {number} failures consecutive failures so far
 * @returns {number} the wait after the latest of them
 */
function cooldownMs(failures) {
  if (failures <= 0) return 0;
  return COOLDOWNS_MS[failures - 1] ?? MAX_COOLDOWN_MS;
}

/**
 * @param {{ now?: () => number }} [options] `now` is a monotonic clock in
 *   milliseconds
 */
function createCertBackoff(options = {}) {
  const now = options.now || (() => performance.now());

  /** @type {Map<string, { failures: number, failedAt: number }>} */
  const failed = new Map();

  /**
   * @param {string} domain
   * @returns {boolean} whether a request for the domain may be made now
   */
  function mayRequest(domain) {
    const entry = failed.get(domain);
    if (!entry) return true;
    return now() - entry.failedAt >= cooldownMs(entry.failures);
  }

  /**
   * @param {string} domain
   * @returns {{ failures: number, retryInMs: number }}
   */
  function recordFailure(domain) {
    const failures = (failed.get(domain)?.failures ?? 0) + 1;
    failed.set(domain, { failures, failedAt: now() });
    return { failures, retryInMs: cooldownMs(failures) };
  }

  /** @param {string} domain */
  function recordSuccess(domain) {
    failed.delete(domain);
  }

  /** @returns {number} domains currently held back or awaiting a retry */
  function size() {
    return failed.size;
  }

  return {
    mayRequest, recordFailure, recordSuccess, size,
  };
}

module.exports = {
  MAX_COOLDOWN_MS,
  cooldownMs,
  createCertBackoff,
};
