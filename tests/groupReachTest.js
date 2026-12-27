/* eslint-disable func-names */
const chai = require('chai');
const http = require('http');
const config = require('config');
const app = require('../src/lib/server');
const haproxyTemplate = require('../src/services/haproxyTemplate');
const {
  PROBE_PATH, createGroupReach, fetchProbe, groupIdentity, identity, isPublicIPv4,
} = require('../src/services/domain/groupReach');

const { expect } = chai;

const GROUP = ['5.39.57.42', '146.190.83.190', '5.161.211.14'];
const OTHER_GROUP = ['5.39.57.45', '146.190.105.10', '5.161.81.155'];
const PROXY = ['104.21.33.96', '172.67.189.129'];

function harness({ records = {}, answers = {}, groupIPs = GROUP } = {}) {
  const probed = [];
  const reach = createGroupReach({
    groupIPs,
    resolve: async (hostname) => records[hostname] || [],
    probe: async (address, hostname) => {
      probed.push({ address, hostname });
      const answer = answers[address];
      if (answer === undefined) throw new Error('connect ECONNREFUSED');
      return answer;
    },
  });
  return { reach, probed };
}

describe('groupReach', () => {
  describe('groupIdentity', () => {
    it('is the same whatever order a balancer lists its group in', () => {
      expect(groupIdentity(GROUP)).to.equal(groupIdentity([...GROUP].reverse()));
    });

    it('differs between groups', () => {
      expect(groupIdentity(GROUP)).to.not.equal(groupIdentity(OTHER_GROUP));
    });
  });

  describe('isPublicIPv4', () => {
    it('accepts addresses routed on the internet', () => {
      ['104.21.33.96', '5.39.57.42', '172.67.189.129', '172.32.0.1', '100.128.0.1'].forEach((address) => {
        expect(isPublicIPv4(address), address).to.equal(true);
      });
    });

    it('rejects private, loopback, link-local, shared, reserved and non-IPv4 addresses', () => {
      [
        '10.100.0.157', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1',
        '100.64.0.1', '0.0.0.0', '198.18.0.1', '224.0.0.1', '255.255.255.255',
        '192.88.99.1', '192.0.2.1', '198.51.100.1', '203.0.113.1', '::1', 'example.com', '',
      ].forEach((address) => {
        expect(isPublicIPv4(address), address).to.equal(false);
      });
    });
  });

  describe('check', () => {
    it('reaches by dns when an A record is one of the group, without probing', async () => {
      const { reach, probed } = harness({ records: { 'shop.example.com': ['5.161.211.14'] } });
      expect(await reach.check('shop.example.com')).to.deep.equal({ addresses: ['5.161.211.14'], via: 'dns' });
      expect(probed).to.deep.equal([]);
    });

    it('counts the balancer\'s further own addresses as the group', async () => {
      const { reach } = harness({ records: { 'shop.example.com': ['203.0.113.7'] } });
      const result = await reach.check('shop.example.com', ['fdm-fn-1-1.runonflux.io', '203.0.113.7']);
      expect(result.via).to.equal('dns');
    });

    it('reaches by http when a proxy address answers with this group\'s identity', async () => {
      const { reach, probed } = harness({
        records: { 'www.example.com': PROXY },
        answers: { [PROXY[0]]: `${groupIdentity(GROUP)}\n` },
      });
      expect(await reach.check('www.example.com')).to.deep.equal({ addresses: PROXY, via: 'http' });
      expect(probed).to.deep.equal([{ address: PROXY[0], hostname: 'www.example.com' }]);
    });

    it('tries the next address when one does not answer', async () => {
      const { reach, probed } = harness({
        records: { 'www.example.com': PROXY },
        answers: { [PROXY[1]]: groupIdentity(GROUP) },
      });
      expect((await reach.check('www.example.com')).via).to.equal('http');
      expect(probed.map((p) => p.address)).to.deep.equal(PROXY);
    });

    it('does not reach when the answer is another group\'s identity', async () => {
      const { reach } = harness({
        records: { 'www.example.com': PROXY },
        answers: { [PROXY[0]]: groupIdentity(OTHER_GROUP), [PROXY[1]]: groupIdentity(OTHER_GROUP) },
      });
      expect((await reach.check('www.example.com')).via).to.equal(null);
    });

    it('does not reach when the answer is some other page', async () => {
      const { reach } = harness({
        records: { 'www.example.com': PROXY },
        answers: { [PROXY[0]]: '<html>parked</html>', [PROXY[1]]: '' },
      });
      expect((await reach.check('www.example.com')).via).to.equal(null);
    });

    it('does not reach, and probes nothing, when the hostname has no A record', async () => {
      const { reach, probed } = harness();
      expect(await reach.check('gone.example.com')).to.deep.equal({ addresses: [], via: null });
      expect(probed).to.deep.equal([]);
    });

    it('does not reach, and probes nothing, when the group has no addresses', async () => {
      const { reach, probed } = harness({
        groupIPs: [],
        records: { 'www.example.com': PROXY },
        answers: { [PROXY[0]]: '', [PROXY[1]]: '' },
      });
      expect(await reach.check('www.example.com')).to.deep.equal({ addresses: PROXY, via: null });
      expect(probed).to.deep.equal([]);
    });

    it('never probes an address that is not public', async () => {
      const internal = ['10.100.0.172', '127.0.0.1', '169.254.169.254'];
      const { reach, probed } = harness({
        records: { 'evil.example.com': internal },
        answers: Object.fromEntries(internal.map((address) => [address, groupIdentity(GROUP)])),
      });
      expect((await reach.check('evil.example.com')).via).to.equal(null);
      expect(probed).to.deep.equal([]);
    });

    it('probes at most four addresses of a hostname', async () => {
      const many = ['104.21.0.1', '104.21.0.2', '104.21.0.3', '104.21.0.4', '104.21.0.5', '104.21.0.6'];
      const { reach, probed } = harness({ records: { 'wide.example.com': many } });
      expect((await reach.check('wide.example.com')).via).to.equal(null);
      expect(probed.map((p) => p.address)).to.deep.equal(many.slice(0, 4));
    });
  });

  describe('fetchProbe', () => {
    const seen = [];
    let server;
    let address;

    function respond(req, res) {
      seen.push({ url: req.url, host: req.headers.host });
      if (req.headers.host === 'redirected.example.com') {
        res.writeHead(301, { Location: `http://${address}/elsewhere` }).end();
      } else if (req.url === '/elsewhere') {
        res.end('followed');
      } else if (req.headers.host === 'missing.example.com') {
        res.writeHead(404).end('Not found');
      } else if (req.headers.host === 'huge.example.com') {
        res.end('x'.repeat(64 * 1024));
      } else {
        res.end('an-identity');
      }
    }

    before((done) => {
      server = http.createServer(respond);
      server.listen(0, '127.0.0.1', () => {
        address = `127.0.0.1:${server.address().port}`;
        done();
      });
    });

    after((done) => {
      server.closeAllConnections();
      server.close(done);
    });

    beforeEach(() => {
      seen.length = 0;
    });

    async function outcome(hostname) {
      try {
        return { body: await fetchProbe(address, hostname) };
      } catch (error) {
        return { rejected: true };
      }
    }

    it('asks the address for the probe path, naming the hostname as Host', async () => {
      expect(await outcome('www.example.com')).to.deep.equal({ body: 'an-identity' });
      expect(seen).to.deep.equal([{ url: PROBE_PATH, host: 'www.example.com' }]);
    });

    it('rejects a redirect without following it', async () => {
      expect(await outcome('redirected.example.com')).to.deep.equal({ rejected: true });
      expect(seen.map((request) => request.url)).to.deep.equal([PROBE_PATH]);
    });

    it('rejects a status other than 200', async () => {
      expect(await outcome('missing.example.com')).to.deep.equal({ rejected: true });
    });

    it('rejects a body longer than an identity can be', async () => {
      expect(await outcome('huge.example.com')).to.deep.equal({ rejected: true });
    });
  });

  describe('the manager\'s own server', () => {
    let server;
    let address;

    before((done) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        address = `127.0.0.1:${server.address().port}`;
        done();
      });
    });

    after((done) => {
      server.closeAllConnections();
      server.close(done);
    });

    it('answers the probe path with its group\'s identity, for any Host', async () => {
      expect(await fetchProbe(address, 'www.example.com')).to.equal(identity);
      expect(identity).to.equal(groupIdentity(GROUP));
    });

    it('tells a proxy in front not to cache the answer', (done) => {
      http.get(`http://${address}${PROBE_PATH}`, (res) => {
        expect(res.statusCode).to.equal(200);
        expect(res.headers['cache-control']).to.equal('no-store');
        res.resume();
        done();
      });
    });
  });

  describe('the balancer\'s port-80 frontend', () => {
    const appsConfig = haproxyTemplate.createAppsHaproxyConfig([{
      domain: 'myapp.app.runonflux.io',
      appName: 'myapp',
      name: 'myapp',
      port: 36127,
      ips: ['1.2.3.4:16127'],
      healthcheck: [],
      serverConfig: '',
      mode: 'http',
    }]);
    const start = appsConfig.indexOf('\nfrontend wwwhttp\n');
    const frontend = appsConfig.slice(start, appsConfig.indexOf('\nfrontend wwwhttps\n'));

    it('hands the probe path, and only that exact path, to the manager\'s own server', () => {
      expect(start).to.be.above(-1);
      expect(frontend).to.include(`acl domain-check-acl path ${PROBE_PATH}\n`);
      expect(appsConfig).to.include(`backend cloudflare-flux-backend\n  server cloudflareflux 127.0.0.1:${config.server.port}\n`);
    });

    it('answers the probe itself, ahead of the challenge directory the path is in', () => {
      expect(PROBE_PATH.startsWith('/.well-known/acme-challenge/')).to.equal(true);
      const probeRule = frontend.indexOf('use_backend cloudflare-flux-backend if domain-check-acl\n');
      const challengeRule = frontend.indexOf('use_backend letsencrypt-backend if letsencrypt-acl\n');
      expect(probeRule).to.be.above(-1);
      expect(challengeRule).to.be.above(probeRule);
    });

    it('does not redirect the probe path to https', () => {
      expect(frontend).to.include('acl letsencrypt-acl path_beg /.well-known/acme-challenge/\n');
      expect(frontend).to.include('redirect scheme https if !letsencrypt-acl !cloudflare-flux-acl\n');
    });
  });
});
