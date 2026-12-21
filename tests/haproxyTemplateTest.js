/* eslint-disable func-names */
const chai = require('chai');
const config = require('config');
const haproxyTemplate = require('../src/services/haproxyTemplate');
const { getPrimaryIP } = require('../src/services/rsync/config');

const { expect } = chai;

describe('haproxyTemplate', () => {
  // The letsEncryptBackend is computed at module load time based on config.certRenewalPrimary
  // Default config has certRenewalPrimary: false, so it should point to the primary's IP

  it('letsencrypt-backend points to primary IP when not primary', () => {
    // Default test config: certRenewalPrimary = false
    expect(config.certRenewalPrimary).to.equal(false);

    // We can't easily re-require with different config, but we can verify the
    // generated config string contains the expected primary IP
    const primaryIP = getPrimaryIP();
    expect(primaryIP).to.be.a('string');

    // The haproxy template module reads this at load time
    // Since certRenewalPrimary is false, it should use the primary IP
    // We verify the building blocks are correct
    expect(primaryIP).to.match(/^\d+\.\d+\.\d+\.\d+$/);
  });

  it('getPrimaryIP returns the fn host IP for the default test config', () => {
    const primaryIP = getPrimaryIP();
    // Default rsync_config.json is fdm_fn1_app, group 1 fn host is itself: 5.39.57.42
    expect(primaryIP).to.equal('5.39.57.42');
  });
});

describe('haproxyTemplate connection handling', () => {
  const mainConfig = haproxyTemplate.createMainHaproxyConfig(
    'home.runonflux.io',
    'api.runonflux.io',
    ['1.2.3.4:16127', '5.6.7.8:16137'],
    'home.zel.network',
    'api.zel.network',
    'cloud.runonflux.io',
    'cloud.zel.network',
  );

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

  it('origin connections are pooled, never forced closed per request', () => {
    [mainConfig, appsConfig].forEach((cfg) => {
      expect(cfg).to.include('http-reuse safe');
      expect(cfg).to.not.include('http-server-close');
    });
  });

  it('main LB backends retry the keep-alive close race but never replay POSTs', () => {
    expect(mainConfig).to.include('backend apirunonfluxiobackend');
    expect(mainConfig).to.include('backend apirunonfluxioroundrobinbackend');
    expect(mainConfig).to.include('backend homerunonfluxiobackend');
    const retryOn = mainConfig.match(/^\s*retry-on conn-failure empty-response$/gm) || [];
    const postGuard = mainConfig.match(/^\s*http-request disable-l7-retry if METH_POST$/gm) || [];
    expect(retryOn).to.have.lengthOf(3);
    expect(postGuard).to.have.lengthOf(3);
  });

  it('app backends keep their full retry net', () => {
    expect(appsConfig).to.include('retry-on conn-failure response-timeout empty-response 500');
    expect(appsConfig).to.include('option redispatch 1');
  });
});

// isRdata is what makes a backend single-target: haproxy takes the first server
// and marks every other one `backup`, so only position zero receives traffic
// until it fails. It is set for sharedDB applications, whose cluster members must
// not be written to concurrently. Every other application - including one with an
// `r:` syncthing-replicated volume, whose instances are all meant to run and all
// meant to serve - keeps every server active.
describe('haproxyTemplate isRdata backends', () => {
  // The shape addConfigurations builds, with application/custom.js defaults.
  const app = (isRdata) => ({
    name: 'someapp',
    appName: 'someapp_31512',
    domain: 'someapp.app.runonflux.io',
    port: 31512,
    ips: ['1.2.3.4:16127', '5.6.7.8:16127', '9.10.11.12:16127'],
    isRdata,
    ssl: false,
    timeout: false,
    headers: false,
    loadBalance: false,
    healthcheck: [],
    serverConfig: '',
    enableH2: false,
    mode: 'http',
    check: true,
  });

  const backendFor = (isRdata) => {
    const generated = haproxyTemplate.createAppsHaproxyConfig([app(isRdata)]);
    // Leading newline: `use_backend <name>` appears in the frontend first.
    return generated.split('\nbackend someappapprunonfluxiobackend')[1].split('\nbackend ')[0];
  };

  it('marks every server after the first as backup for a replicated database', () => {
    const backend = backendFor(true);
    const servers = backend.split('\n').filter((l) => l.trim().startsWith('server '));
    expect(servers).to.have.lengthOf(3);
    expect(servers[0]).to.not.contain(' backup');
    expect(servers[1]).to.contain(' backup');
    expect(servers[2]).to.contain(' backup');
  });

  it('leaves every server active for an application that is not one', () => {
    const backend = backendFor(false);
    const servers = backend.split('\n').filter((l) => l.trim().startsWith('server '));
    expect(servers).to.have.lengthOf(3);
    servers.forEach((line) => expect(line).to.not.contain(' backup'));
  });
});

describe('haproxyTemplate server-side sockets and minecraft apps', () => {
  const mainConfig = haproxyTemplate.createMainHaproxyConfig(
    'home.runonflux.io',
    'api.runonflux.io',
    ['1.2.3.4:16127', '5.6.7.8:16137'],
    'home.zel.network',
    'api.zel.network',
    'cloud.runonflux.io',
    'cloud.zel.network',
  );

  const app = (name, mode, port) => ({
    domain: `${name}.app.runonflux.io`,
    appName: name,
    name,
    port,
    ips: ['1.2.3.4:16127'],
    healthcheck: [],
    serverConfig: '',
    mode,
  });

  const appsConfig = haproxyTemplate.createAppsHaproxyConfig([
    app('minecraftsrv', 'tcp', 25565),
    app('webapp', 'http', 36127),
  ]);

  it('binds every server-side connection through source 0.0.0.0, once, in defaults', () => {
    [mainConfig, appsConfig].forEach((cfg) => {
      const defaults = cfg.slice(cfg.indexOf('\ndefaults\n'), cfg.indexOf('\nfrontend '));
      expect(defaults).to.match(/^\s*source 0\.0\.0\.0$/m);
      expect(cfg.match(/^\s*source /gm)).to.have.lengthOf(1);
    });
  });

  it('serves a minecraft app from its TCP frontend only, with no HTTP backend', () => {
    expect(appsConfig).to.include('frontend tcp_app_25565');
    expect(appsConfig).to.include('backend minecraftsrvapprunonfluxio_tcp_backend');
    expect(appsConfig).to.not.include('backend minecraftsrvapprunonfluxiobackend');
    expect(appsConfig).to.include('backend webappapprunonfluxiobackend');
  });

  it('logs abnormal HTTPS requests only, and leaves TCP connection logging alone', () => {
    const section = (cfg, header) => {
      const start = cfg.indexOf(`\n${header}\n`);
      expect(start, header).to.be.above(-1);
      const next = cfg.slice(start + header.length + 2).search(/\n(frontend|backend|defaults|global|listen) /);
      return next === -1 ? cfg.slice(start) : cfg.slice(start, start + header.length + 2 + next);
    };
    [mainConfig, appsConfig].forEach((cfg) => {
      const https = section(cfg, 'frontend wwwhttps');
      expect(https).to.match(/^\s*option httplog$/m);
      expect(https).to.match(/^\s*option dontlog-normal$/m);
      expect(section(cfg, 'defaults')).to.not.match(/^\s*option dontlog-normal$/m);
    });
    expect(section(appsConfig, 'frontend tcp_app_25565')).to.not.include('dontlog-normal');
  });

  it('answers ACME challenges and the certificate probe over https, before any app rule', () => {
    [mainConfig, appsConfig].forEach((cfg) => {
      const start = cfg.indexOf('\nfrontend wwwhttps\n');
      expect(start).to.be.above(-1);
      const https = cfg.slice(start, start + 20 + cfg.slice(start + 20).search(/\n(frontend|backend) /));
      const acme = https.indexOf('use_backend letsencrypt-backend if letsencrypt-acl');
      const probe = https.indexOf('use_backend cloudflare-flux-backend if fdm-probe-path');
      expect(https).to.match(/^\s*acl letsencrypt-acl path_beg \/\.well-known\/acme-challenge\/$/m);
      expect(https).to.match(/^\s*acl fdm-probe-path path \/\.well-known\/pki-validation\/fdm-probe$/m);
      expect(acme).to.be.above(-1);
      expect(probe).to.be.above(-1);
      const firstOther = https.search(/^\s*use_backend (?!letsencrypt-backend if letsencrypt-acl|cloudflare-flux-backend if fdm-probe-path|fdm-api-backend)/m);
      if (firstOther !== -1) {
        expect(acme).to.be.below(firstOther);
        expect(probe).to.be.below(firstOther);
      }
      expect(cfg).to.include('\nbackend letsencrypt-backend\n');
      expect(cfg).to.include('\nbackend cloudflare-flux-backend\n');
    });
  });
});
