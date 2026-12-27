/**
 * Whether a hostname's HTTP traffic arrives at this balancer group.
 *
 * A certificate for a hostname can be issued only when a request for it on
 * port 80 ends at one of the group's balancers. Two cases satisfy that:
 *
 * - `dns`: an A record of the hostname is one of the group's addresses.
 * - `http`: the A records belong to something in front of the group (a CDN
 *   proxy), and a request sent to them for PROBE_PATH comes back with this
 *   group's identity. Every balancer serves PROBE_PATH on port 80.
 *
 * PROBE_PATH is inside the ACME challenge directory because a CDN that
 * redirects all port-80 traffic to HTTPS still passes that directory to the
 * origin, so the probe travels exactly as a certificate authority's HTTP-01
 * request does. A challenge token is 43 random characters and cannot be this
 * name.
 *
 * The probe connects only to public addresses the hostname resolved to, sends
 * the hostname as the Host header and follows no redirect, so a hostname's
 * owner cannot aim it at a private address or at another URL.
 */
const dns = require('dns').promises;
// eslint-disable-next-line no-restricted-modules -- address classification only, no connections
const net = require('net');
const log = require('../../lib/log');
const { createHttpClient } = require('../../lib/outbound');
const { getGroupIPs } = require('../rsync/config');

const PROBE_PATH = '/.well-known/acme-challenge/flux-domain-check';
const DNS_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBED_ADDRESSES = 4;
// Longer than any identity; a larger body is not one.
const MAX_PROBE_BODY_BYTES = 1_024;

const NOT_PUBLIC_SUBNETS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
];

const notPublic = new net.BlockList();
NOT_PUBLIC_SUBNETS.forEach(([network, prefix]) => notPublic.addSubnet(network, prefix, 'ipv4'));

/**
 * @param {string} address
 * @returns {boolean} whether it is an IPv4 address routed on the internet
 */
function isPublicIPv4(address) {
  return net.isIPv4(address) && !notPublic.check(address, 'ipv4');
}

/**
 * The value every balancer of one group answers PROBE_PATH with, and no
 * balancer of another group does.
 *
 * @param {string[]} groupIPs
 * @returns {string}
 */
function groupIdentity(groupIPs) {
  return [...groupIPs].sort().join(',');
}

/**
 * The hostname's A records, empty when it has none or the lookup does not
 * answer within DNS_TIMEOUT_MS.
 *
 * @param {string} hostname
 * @returns {Promise<string[]>}
 */
async function resolveA(hostname) {
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(resolve, DNS_TIMEOUT_MS, []);
  });
  try {
    return await Promise.race([dns.resolve4(hostname).catch(() => []), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const probeClient = createHttpClient({ timeoutMs: PROBE_TIMEOUT_MS });

/**
 * The body a 200 response to PROBE_PATH carries, asked of one address for one
 * hostname. Rejects on any other outcome: another status, a redirect, a body
 * over MAX_PROBE_BODY_BYTES, no answer within PROBE_TIMEOUT_MS.
 *
 * @param {string} address an IPv4 address, optionally with `:port`
 * @param {string} hostname
 * @returns {Promise<string>}
 */
async function fetchProbe(address, hostname) {
  const response = await probeClient.get(`http://${address}${PROBE_PATH}`, {
    headers: { Host: hostname },
    maxRedirects: 0,
    maxContentLength: MAX_PROBE_BODY_BYTES,
    responseType: 'text',
    transformResponse: (body) => body,
    validateStatus: (status) => status === 200,
  });
  return String(response.data);
}

/**
 * @param {{
 *   groupIPs: string[],
 *   resolve?: (hostname: string) => Promise<string[]>,
 *   probe?: (address: string, hostname: string) => Promise<string>,
 * }} options
 */
function createGroupReach(options) {
  const { groupIPs } = options;
  const resolve = options.resolve || resolveA;
  const probe = options.probe || fetchProbe;
  const identity = groupIdentity(groupIPs);

  async function answersAsThisGroup(address, hostname) {
    try {
      return (await probe(address, hostname)).trim() === identity;
    } catch (error) {
      log.debug(`Probe of ${hostname} at ${address} failed: ${error.message}`);
      return false;
    }
  }

  /**
   * @param {string} hostname
   * @param {Array<string|undefined>} [ownAddresses] further addresses of this
   *   balancer that count as the group's
   * @returns {Promise<{ addresses: string[], via: 'dns'|'http'|null }>} the A
   *   records found and how the hostname reaches the group; `via` is null when
   *   it does not
   */
  async function check(hostname, ownAddresses = []) {
    const addresses = await resolve(hostname);
    const own = new Set([...groupIPs, ...ownAddresses]);
    if (addresses.some((address) => own.has(address))) {
      return { addresses, via: 'dns' };
    }
    // A group with no addresses has a blank identity, which any blank page matches.
    if (!identity) return { addresses, via: null };
    const candidates = addresses.filter(isPublicIPv4).slice(0, MAX_PROBED_ADDRESSES);
    // eslint-disable-next-line no-restricted-syntax -- one address at a time, stopping at the first that answers
    for (const address of candidates) {
      // eslint-disable-next-line no-await-in-loop
      if (await answersAsThisGroup(address, hostname)) {
        return { addresses, via: 'http' };
      }
    }
    return { addresses, via: null };
  }

  return { identity, check };
}

const groupReach = createGroupReach({ groupIPs: getGroupIPs() });

module.exports = {
  PROBE_PATH,
  createGroupReach,
  fetchProbe,
  groupIdentity,
  isPublicIPv4,
  identity: groupReach.identity,
  check: groupReach.check,
};
