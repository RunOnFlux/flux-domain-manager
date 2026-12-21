// A custom domain behind Cloudflare's proxy resolves to Cloudflare's addresses,
// never to ours, so the DNS check before a first certificate can't tell whether
// it reaches this FDM group. This asks through the domain itself instead: every
// FDM answers PROBE_PATH with its own public IP (HAProxy sends it to the local
// FDM whatever the Host header, on port 80 and on 443), and Let's Encrypt's
// HTTP-01 check takes the same route. Connections go through lib/outbound.
// eslint-disable-next-line no-restricted-modules -- address parsing only, no connections
const net = require('net');
const { createHttpClient } = require('../../lib/outbound');

// https://www.cloudflare.com/ips-v4/ (checked 20 Dec 2026)
const CLOUDFLARE_IPV4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

const cloudflareRanges = new net.BlockList();
CLOUDFLARE_IPV4.forEach((cidr) => {
  const [address, bits] = cidr.split('/');
  cloudflareRanges.addSubnet(address, Number(bits), 'ipv4');
});

const PROBE_PATH = '/.well-known/pki-validation/fdm-probe';
const PROBE_PREFIX = 'fdm-probe ';
const MAX_BODY_BYTES = 256;
const DEFAULT_TIMEOUT_MS = 5000;

function isCloudflareIP(ip) {
  return net.isIPv4(ip) && cloudflareRanges.check(ip, 'ipv4');
}

function allCloudflare(addresses) {
  return Array.isArray(addresses) && addresses.length > 0 && addresses.every(isCloudflareIP);
}

function probeBody(ip) {
  return `${PROBE_PREFIX}${ip}`;
}

// The IP in a probe answer, or null for anything else (an app's page, the
// fixed pki-validation token an older FDM returns, an error page).
function parseProbeBody(body) {
  if (typeof body !== 'string') return null;
  const text = body.trim();
  if (!text.startsWith(PROBE_PREFIX)) return null;
  const ip = text.slice(PROBE_PREFIX.length);
  return net.isIPv4(ip) ? ip : null;
}

// Cloudflare's "Always Use HTTPS" answers port 80 with a redirect to the same
// URL over https. Let's Encrypt follows that one, so the probe does too; any
// other redirect is not followed.
function isSameProbeOverHttps(location, hostname) {
  try {
    const url = new URL(location);
    return url.protocol === 'https:' && url.hostname === hostname.toLowerCase()
      && (url.port === '' || url.port === '443') && url.pathname === PROBE_PATH;
  } catch (error) {
    return false;
  }
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

const client = createHttpClient({
  timeoutMs: DEFAULT_TIMEOUT_MS,
  headers: { 'User-Agent': 'flux-domain-manager cert probe', 'Cache-Control': 'no-cache' },
});

function probeUrl(protocol, hostname, port, defaultPort) {
  return `${protocol}//${hostname}${port && port !== defaultPort ? `:${port}` : ''}${PROBE_PATH}`;
}

// One GET for PROBE_PATH on `hostname`, connected to `address` (the Cloudflare
// IP the DNS check saw): a DNS answer that changes in between can't send it
// anywhere else. (The outbound agent may reuse a connection to the same name
// from the last 5s, which was pinned the same way.) Redirects are not followed
// here. Resolves to { status, location, body } or null.
async function requestOnce(url, address, timeoutMs) {
  try {
    const res = await client.get(url, {
      timeout: timeoutMs,
      maxRedirects: 0,
      maxContentLength: MAX_BODY_BYTES,
      responseType: 'text',
      transformResponse: [(data) => data],
      validateStatus: () => true,
      lookup: (name, options, callback) => callback(null, address, 4),
    });
    return {
      status: res.status,
      location: res.headers.location,
      body: typeof res.data === 'string' ? res.data : null,
    };
  } catch (error) {
    return null;
  }
}

// Returns the public IP of the FDM that answered through `hostname`, or null.
async function probeThroughProxy(hostname, address, options = {}) {
  if (typeof hostname !== 'string' || !HOSTNAME_RE.test(hostname) || !net.isIPv4(address)) return null;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  let res = await requestOnce(probeUrl('http:', hostname, options.httpPort, 80), address, timeoutMs);
  if (res && res.status >= 300 && res.status < 400 && isSameProbeOverHttps(res.location, hostname)) {
    res = await requestOnce(probeUrl('https:', hostname, options.httpsPort, 443), address, timeoutMs);
  }
  if (!res || res.status !== 200) return null;
  return parseProbeBody(res.body);
}

module.exports = {
  PROBE_PATH,
  isCloudflareIP,
  allCloudflare,
  probeBody,
  parseProbeBody,
  isSameProbeOverHttps,
  probeThroughProxy,
};
