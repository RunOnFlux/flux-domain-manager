/* eslint-disable no-restricted-syntax */
const config = require('config');
const fs = require('fs').promises;
const fsSync = require('fs');
const util = require('util');
const execFile = util.promisify(require('child_process').execFile);
const { DOMAIN_TYPE } = require('../constants');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const {
  listDNSRecords, deleteDNSRecordCloudflare, deleteDNSRecordPDNS, createDNSRecord,
} = require('./dns');
const dnsCache = require('./dnsCache');
const groupReach = require('./groupReach');
const { createCertBackoff } = require('./certBackoff');

const CERT_DIR = `/etc/ssl/${config.certFolder}`;
const LETSENCRYPT_LIVE_DIR = '/etc/letsencrypt/live';
const CONCURRENCY_LIMIT = 10;

async function checkCertificatePresetForDomain(domain) {
  try {
    if (domain.endsWith(`${config.appSubDomain}.${config.mainDomain}`) || domain.endsWith('app.runonflux.io') || domain.endsWith('app2.runonflux.io')) {
      return true;
    }
    const path = `${CERT_DIR}/${domain}.pem`;
    const pathB = `${LETSENCRYPT_LIVE_DIR}/${domain}/fullchain.pem`;
    await fs.access(path); // only check if file exists. Does not check permissions
    await fs.access(pathB); // only check if file exists. Does not check permissions
    const fileSize = fsSync.statSync(path).size;
    const fileSizeB = fsSync.statSync(pathB).size;
    if (fileSize > 128 && fileSizeB > 10) { // it can be an empty file.
      return true;
    }
    return false;
  } catch (error) {
    return false;
  }
}

// Run without a shell: the domain is one argument however it is spelled.
async function obtainDomainCertificate(domain) {
  // execFile rejects on non-zero exit code
  await execFile('sudo', ['certbot', 'certonly', '--standalone', '-d', domain, '--non-interactive', '--agree-tos', '--email', config.emailDomain, '--http-01-port=8787']);
  const fullchainPath = `${LETSENCRYPT_LIVE_DIR}/${domain}/fullchain.pem`;
  const privkeyPath = `${LETSENCRYPT_LIVE_DIR}/${domain}/privkey.pem`;
  await fs.access(fullchainPath);
  await fs.access(privkeyPath);
  const { stdout: pem } = await execFile('sudo', ['cat', fullchainPath, privkeyPath]);
  await fs.writeFile(`${CERT_DIR}/${domain}.pem`, pem);
}

async function getCertDaysRemaining(domain) {
  try {
    const pemPath = `${CERT_DIR}/${domain}.pem`;
    await fs.access(pemPath);
    const { stdout } = await execFile('openssl', ['x509', '-enddate', '-noout', '-in', pemPath]);
    const match = stdout.match(/notAfter=(.+)/);
    if (!match) return null;
    const expiryDate = new Date(match[1].trim());
    const now = new Date();
    return (expiryDate - now) / (1000 * 60 * 60 * 24);
  } catch (error) {
    return null;
  }
}

// A domain's first certificate is obtained only when its port-80 traffic
// arrives at this balancer group.
async function domainReachesThisGroup(hostname, FDMnameOrIP, myIP) {
  try {
    if (!FDMnameOrIP) {
      return false;
    }
    const { via } = await groupReach.check(hostname, [FDMnameOrIP, myIP]);
    return via !== null;
  } catch (error) {
    log.warn(error);
    return false;
  }
}

// return true if some domain operation was done
// return false if no domain operation was done
async function checkAndAdjustDNSrecordForDomain(domain, myFDMnameORip) {
  try {
    const dnsRecords = await listDNSRecords(domain);
    // delete bad
    for (const record of dnsRecords) { // async inside
      let adjustedRecord = record.content;
      if (adjustedRecord && config.pDNS.enabled) {
        adjustedRecord = adjustedRecord.slice(0, -1);
      }
      if (myFDMnameORip && typeof myFDMnameORip === 'string' && record.content && (adjustedRecord !== myFDMnameORip || record.proxied === true)) {
        // delete the record
        if (config.cloudflare.enabled) {
          // eslint-disable-next-line no-await-in-loop
          await deleteDNSRecordCloudflare(record); // may throw
          log.info(`Record ${record.id} of ${record.name} on ${record.content} deleted`);
        } else if (config.pDNS.enabled) {
          // eslint-disable-next-line no-await-in-loop
          await deleteDNSRecordPDNS(record.name, record.content, record.type, record.ttl); // may throw
          log.info(`Record ${record.name} on ${record.content} deleted`);
        }
      }
    }
    const correctRecords = dnsRecords.filter((record) => ((record.content === myFDMnameORip || (record.content && record.content.slice(0, -1) === myFDMnameORip)) && (record.proxied === undefined || record.proxied === false)));
    if (correctRecords.length === 0) {
      await createDNSRecord(domain, myFDMnameORip, config.domainAppType);
      return true;
    }
    if (correctRecords.length > 1) {
      // delete all except the first one
      correctRecords.shift(); // remove first record from records to delete
      for (const record of correctRecords) { // async inside
        // delete the record
        if (config.cloudflare.enabled) {
          // eslint-disable-next-line no-await-in-loop
          await deleteDNSRecordCloudflare(record); // may throw
          log.info(`Duplicate Record ${record.id} of ${record.name} on ${record.content} deleted`);
        } else if (config.pDNS.enabled) {
          // eslint-disable-next-line no-await-in-loop
          await deleteDNSRecordPDNS(record.name, record.content, record.type, record.ttl); // may throw
          log.info(`Duplicate Record ${record.name} on ${record.content} deleted`);
        }
      }
      return true;
    }
    // only one record exists and is correct
    log.info(`Record for domain ${domain} is set correctly`);
    return false;
  } catch (error) {
    log.error(error);
    return true;
  }
}

function formatHours(ms) {
  return `${Math.round(ms / (60 * 60 * 1000))}h`;
}

/**
 * The certificate pass over a list of domains.
 *
 * @param {{
 *   certificatePresent?: (domain: string) => Promise<boolean>,
 *   daysRemaining?: (domain: string) => Promise<number|null>,
 *   reachesGroup?: (domain: string, fdmOrIP: string, myIP: string) => Promise<boolean>,
 *   obtain?: (domain: string) => Promise<void>,
 *   backoff?: ReturnType<typeof createCertBackoff>,
 * }} [collaborators]
 */
function createCertificateOperations(collaborators = {}) {
  const certificatePresent = collaborators.certificatePresent || checkCertificatePresetForDomain;
  const daysRemainingOf = collaborators.daysRemaining || getCertDaysRemaining;
  const reachesGroup = collaborators.reachesGroup || domainReachesThisGroup;
  const obtain = collaborators.obtain || obtainDomainCertificate;
  const backoff = collaborators.backoff || createCertBackoff();

  // Phase 1: Parallel check to determine what action each domain needs
  async function checkDomainAction(appDomain, type, fdmOrIP, myIP) {
    try {
      if (appDomain === 'ethereumnodelight.app.runonflux.io') return { domain: appDomain, action: 'skip' };
      if (appDomain.length > 64) return { domain: appDomain, action: 'skip', reason: 'too long' };

      const isAutomated = type === DOMAIN_TYPE.CUSTOM ? config.automateCertificates : config.automateCertificatesForFDMdomains;
      if (!isAutomated && !config.manageCertificateOnly) return { domain: appDomain, action: 'skip' };

      // A domain whose last request failed is not looked at again until it may be asked for.
      if (!backoff.mayRequest(appDomain)) {
        return { domain: appDomain, action: 'skip', reason: 'cert backoff' };
      }

      const isCertificatePresent = await certificatePresent(appDomain);

      if (!isCertificatePresent) {
        // No cert — check the domain reaches this group (with cache)
        if (!dnsCache.shouldCheckDomain(appDomain)) {
          return { domain: appDomain, action: 'skip', reason: 'dns backoff' };
        }
        const domainReachesGroup = await reachesGroup(appDomain, fdmOrIP, myIP);
        if (!domainReachesGroup) {
          dnsCache.recordFailure(appDomain);
          return { domain: appDomain, action: 'skip', reason: 'dns not pointed' };
        }
        dnsCache.recordSuccess(appDomain);
        return { domain: appDomain, action: 'obtain' };
      }

      // Cert exists — check if renewal needed (expired or expiring within 30 days)
      const daysRemaining = await daysRemainingOf(appDomain);
      if (daysRemaining !== null && daysRemaining < 30) {
        return { domain: appDomain, action: 'renew', daysRemaining: Math.round(daysRemaining) };
      }
      return { domain: appDomain, action: 'skip' };
    } catch (error) {
      log.warn(`Error checking ${appDomain}: ${error.message}`);
      return { domain: appDomain, action: 'skip' };
    }
  }

  // Asks for one certificate. Returns whether a new one was written.
  async function requestCertificate(result) {
    if (result.action === 'obtain') {
      log.info(`Obtaining certificate for ${result.domain}`);
    } else {
      log.info(`Renewing certificate for ${result.domain} (${result.daysRemaining} days remaining)`);
    }
    try {
      await obtain(result.domain);
      backoff.recordSuccess(result.domain);
      return true;
    } catch (error) {
      const { failures, retryInMs } = backoff.recordFailure(result.domain);
      log.warn(`Cert operation failed for ${result.domain} (${failures} in a row, next attempt in ${formatHours(retryInMs)}): ${error.message}`);
      return false;
    }
  }

  /**
   * @returns {Promise<{ success: boolean, certsChanged: boolean }>} `certsChanged`
   *   is true when at least one certificate was written
   */
  async function executeCertificateOperations(domains, type, fdmOrIP, myIP) {
    try {
      // Phase 1: DNS adjustments (sequential, only for FDM type)
      if (type === DOMAIN_TYPE.FDM && config.adjustFDMdomains) {
        for (const appDomain of domains) {
          // eslint-disable-next-line no-await-in-loop
          const wasDomainAdjusted = await checkAndAdjustDNSrecordForDomain(appDomain, fdmOrIP);
          if (wasDomainAdjusted) {
            log.info(`Domain ${appDomain} was adjusted on DNS`);
            // eslint-disable-next-line no-await-in-loop
            await serviceHelper.timeout(1 * 1000);
          }
        }
      }

      // Phase 2: Parallel checks to determine actions
      const checkTasks = domains.map(
        (domain) => () => checkDomainAction(domain, type, fdmOrIP, myIP),
      );
      const results = await serviceHelper.runWithConcurrency(checkTasks, CONCURRENCY_LIMIT);

      const actions = results
        .filter((r) => r.status === 'fulfilled')
        .map((r) => r.value);

      // Phase 3: Sequential certbot calls for domains that need certs
      const written = { obtain: 0, renew: 0 };
      let failed = 0;
      for (const result of actions) {
        if (result.action === 'obtain' || result.action === 'renew') {
          // eslint-disable-next-line no-await-in-loop
          if (await requestCertificate(result)) {
            written[result.action] += 1;
          } else {
            failed += 1;
          }
        }
      }

      const skippedDns = actions.filter((a) => a.reason === 'dns backoff').length;
      const skippedCert = actions.filter((a) => a.reason === 'cert backoff').length;
      const certsChanged = written.obtain > 0 || written.renew > 0;
      if (certsChanged || failed || skippedDns || skippedCert) {
        log.info(`Cert ops: ${written.obtain} obtained, ${written.renew} renewed, ${failed} failed, ${skippedDns} skipped (dns backoff), ${skippedCert} skipped (cert backoff), ${dnsCache.getCacheSize()} cached failures`);
      }

      return { success: true, certsChanged };
    } catch (error) {
      log.error(error);
      return { success: false, certsChanged: false };
    }
  }

  return { executeCertificateOperations };
}

const { executeCertificateOperations } = createCertificateOperations();

function shouldRemoveStaleCert(daysRemaining) {
  if (daysRemaining === null) return false;
  return daysRemaining < -30;
}

async function cleanupStaleCerts() {
  try {
    const files = (await fs.readdir(CERT_DIR)).filter((file) => file.endsWith('.pem'));
    let removed = 0;

    for (const file of files) {
      const domain = file.slice(0, -4); // strip .pem

      // eslint-disable-next-line no-await-in-loop
      const daysRemaining = await getCertDaysRemaining(domain);
      if (shouldRemoveStaleCert(daysRemaining)) {
        log.info(`Removing stale cert for ${domain} (expired ${Math.round(-daysRemaining)} days ago)`);
        // eslint-disable-next-line no-await-in-loop
        await fs.unlink(`${CERT_DIR}/${file}`).catch(() => {});
        removed += 1;
      }
    }

    if (removed) {
      log.info(`Cert cleanup: removed ${removed} expired certs`);
    }
    return removed > 0;
  } catch (error) {
    log.warn(`Error cleaning orphaned certs: ${error.message}`);
    return false;
  }
}

module.exports = {
  createCertificateOperations,
  executeCertificateOperations,
  cleanupStaleCerts,
  shouldRemoveStaleCert,
};
