/* eslint-disable func-names */
const chai = require('chai');
const http = require('http');
const {
  PROBE_PATH,
  isCloudflareIP,
  allCloudflare,
  probeBody,
  parseProbeBody,
  isSameProbeOverHttps,
  probeThroughProxy,
} = require('../src/services/domain/proxyProbe');

const { expect } = chai;

// Not resolvable: a probe that reaches the test server proves the connection
// goes to the given address, not to whatever the name resolves to.
const HOST = 'probe.example.test';

function startServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push({ host: req.headers.host, url: req.url });
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, requests }));
  });
}

function stopServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

describe('proxyProbe', () => {
  describe('isCloudflareIP / allCloudflare', () => {
    it('recognises Cloudflare edge addresses', () => {
      expect(isCloudflareIP('104.21.33.96')).to.equal(true);
      expect(isCloudflareIP('172.67.189.129')).to.equal(true);
      expect(isCloudflareIP('188.114.97.3')).to.equal(true);
    });

    it('rejects other addresses and non-addresses', () => {
      expect(isCloudflareIP('5.39.57.42')).to.equal(false);
      expect(isCloudflareIP('10.100.0.157')).to.equal(false);
      expect(isCloudflareIP('2606:4700::6815:2160')).to.equal(false);
      expect(isCloudflareIP('not-an-ip')).to.equal(false);
      expect(isCloudflareIP(undefined)).to.equal(false);
    });

    it('needs every address to be Cloudflare and at least one address', () => {
      expect(allCloudflare(['104.21.33.96', '172.67.189.129'])).to.equal(true);
      expect(allCloudflare(['104.21.33.96', '5.39.57.42'])).to.equal(false);
      expect(allCloudflare([])).to.equal(false);
      expect(allCloudflare(undefined)).to.equal(false);
    });
  });

  describe('probeBody / parseProbeBody', () => {
    it('round-trips an IPv4 address', () => {
      expect(parseProbeBody(probeBody('5.39.57.42'))).to.equal('5.39.57.42');
      expect(parseProbeBody(`${probeBody('5.161.211.14')}\n`)).to.equal('5.161.211.14');
    });

    it('returns null for anything that is not a probe answer', () => {
      expect(parseProbeBody('ca3-b1970edefd4c4eacb7a7b70c41fc433e')).to.equal(null);
      expect(parseProbeBody('fdm-probe not-an-ip')).to.equal(null);
      expect(parseProbeBody('<html>fdm-probe 5.39.57.42</html>')).to.equal(null);
      expect(parseProbeBody('')).to.equal(null);
      expect(parseProbeBody(null)).to.equal(null);
    });
  });

  describe('isSameProbeOverHttps', () => {
    it('accepts the same probe URL over https', () => {
      expect(isSameProbeOverHttps(`https://${HOST}${PROBE_PATH}`, HOST)).to.equal(true);
      expect(isSameProbeOverHttps(`https://${HOST}:443${PROBE_PATH}`, HOST)).to.equal(true);
      expect(isSameProbeOverHttps(`https://${HOST}${PROBE_PATH}`, 'Probe.Example.Test')).to.equal(true);
    });

    it('rejects other schemes, hosts, ports and paths', () => {
      expect(isSameProbeOverHttps(`http://${HOST}${PROBE_PATH}`, HOST)).to.equal(false);
      expect(isSameProbeOverHttps(`https://other.example${PROBE_PATH}`, HOST)).to.equal(false);
      expect(isSameProbeOverHttps(`https://${HOST}:8443${PROBE_PATH}`, HOST)).to.equal(false);
      expect(isSameProbeOverHttps(`https://${HOST}/`, HOST)).to.equal(false);
      expect(isSameProbeOverHttps('http://10.100.0.170/api/', HOST)).to.equal(false);
      expect(isSameProbeOverHttps(undefined, HOST)).to.equal(false);
      expect(isSameProbeOverHttps('not a url', HOST)).to.equal(false);
    });
  });

  describe('probeThroughProxy', () => {
    let ctx;

    afterEach(async () => {
      if (ctx) await stopServer(ctx.server);
      ctx = null;
    });

    it('returns the IP an FDM answers with, sending the domain as Host', async () => {
      ctx = await startServer((req, res) => {
        res.end(req.url === PROBE_PATH ? probeBody('5.39.57.42') : 'wrong path');
      });
      const ip = await probeThroughProxy(HOST, '127.0.0.1', { httpPort: ctx.port, timeoutMs: 2000 });
      expect(ip).to.equal('5.39.57.42');
      expect(ctx.requests).to.have.length(1);
      expect(ctx.requests[0].host).to.equal(`${HOST}:${ctx.port}`);
      expect(ctx.requests[0].url).to.equal(PROBE_PATH);
    });

    it('returns null for the fixed token an older FDM returns', async () => {
      ctx = await startServer((req, res) => res.end('ca3-b1970edefd4c4eacb7a7b70c41fc433e'));
      expect(await probeThroughProxy(HOST, '127.0.0.1', { httpPort: ctx.port, timeoutMs: 2000 })).to.equal(null);
    });

    it('returns null for a non-200 answer', async () => {
      ctx = await startServer((req, res) => {
        res.statusCode = 404;
        res.end(probeBody('5.39.57.42'));
      });
      expect(await probeThroughProxy(HOST, '127.0.0.1', { httpPort: ctx.port, timeoutMs: 2000 })).to.equal(null);
    });

    it('does not follow a redirect anywhere but the same probe over https', async () => {
      ctx = await startServer((req, res) => {
        res.statusCode = 301;
        res.setHeader('Location', 'http://10.100.0.170/api/');
        res.end();
      });
      expect(await probeThroughProxy(HOST, '127.0.0.1', { httpPort: ctx.port, timeoutMs: 2000 })).to.equal(null);
      expect(ctx.requests).to.have.length(1);
    });

    it('returns null for an oversized answer', async () => {
      ctx = await startServer((req, res) => res.end(`${probeBody('5.39.57.42')}${' '.repeat(4096)}`));
      expect(await probeThroughProxy(HOST, '127.0.0.1', { httpPort: ctx.port, timeoutMs: 2000 })).to.equal(null);
    });

    it('returns null when nothing answers in time', async () => {
      ctx = await startServer(() => {});
      const started = Date.now();
      expect(await probeThroughProxy(HOST, '127.0.0.1', { httpPort: ctx.port, timeoutMs: 200 })).to.equal(null);
      expect(Date.now() - started).to.be.below(2000);
    });

    it('refuses a hostname or address that is not plain, without connecting', async () => {
      ctx = await startServer((req, res) => res.end(probeBody('5.39.57.42')));
      const opts = { httpPort: ctx.port, timeoutMs: 2000 };
      expect(await probeThroughProxy('evil.example@127.0.0.1', '127.0.0.1', opts)).to.equal(null);
      expect(await probeThroughProxy('127.0.0.1', '127.0.0.1', opts)).to.equal(null);
      expect(await probeThroughProxy('a.example/b', '127.0.0.1', opts)).to.equal(null);
      expect(await probeThroughProxy(HOST, 'localhost', opts)).to.equal(null);
      expect(await probeThroughProxy(undefined, '127.0.0.1', opts)).to.equal(null);
      expect(ctx.requests).to.have.length(0);
    });

    it('returns null when the connection is refused', async () => {
      ctx = await startServer(() => {});
      const { port } = ctx;
      await stopServer(ctx.server);
      ctx = null;
      expect(await probeThroughProxy(HOST, '127.0.0.1', { httpPort: port, timeoutMs: 2000 })).to.equal(null);
    });
  });
});
