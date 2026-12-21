/* eslint-disable no-useless-escape */
/* eslint-disable no-restricted-syntax */
const configGlobal = require('config');
const fs = require('fs').promises;
// eslint-disable-next-line no-restricted-modules -- address parsing only, no connections
const net = require('net');
const log = require('../lib/log');
const { cmdAsync, TEMP_HAPROXY_CONFIG, HAPROXY_CONFIG } = require('./constants');
const { matchRule } = require('./serviceHelper');
const { getPrimaryIP } = require('./rsync/config');
const { reloadAndVerify, formatFailure } = require('./haproxyReload');
const alerts = require('./alertService');
const { isHaproxyTimeout } = require('./application/timeout');
const {
  resolveVerifiedTlsApps, verifiedServerOptions, applyVerifiedTls, reportOnce,
} = require('./application/verifiedTls');

let lastHaproxyConfig;
let consecutivePublishFailures = 0;

const haproxyPrefix = `
global
  ${configGlobal.cloudflare.manageapp ? 'lua-load /etc/haproxy/haproxy_minecraft.lua' : ''}
  maxconn 50000
  log /dev/log    local0 info alert
  log /dev/log    local1 warning alert
  chroot /var/lib/haproxy
  stats socket /run/haproxy/admin.sock mode 660 level admin expose-fd listeners
  stats timeout 30s
  user haproxy
  group haproxy
  daemon
  server-state-file /tmp/server-state             # State file path

  # Default SSL material locations
  ca-base /etc/ssl/certs
  crt-base /etc/ssl/private

  # intermediate configuration
  ssl-default-bind-curves X25519:prime256v1:secp384r1
  ssl-default-bind-ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384
  ssl-default-bind-ciphersuites TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256
  ssl-default-bind-options prefer-client-ciphers ssl-min-ver TLSv1.2 no-tls-tickets

  ssl-default-server-curves X25519:prime256v1:secp384r1
  ssl-default-server-ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384
  ssl-default-server-ciphersuites TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256
  ssl-default-server-options ssl-min-ver TLSv1.2 no-tls-tickets

  # curl https://ssl-config.mozilla.org/ffdhe4096.txt > /etc/haproxy/dhparam
  ssl-dh-param-file /etc/haproxy/dhparam

defaults
  load-server-state-from-file global
  log     global
  mode    http
  # Keep server-side connections alive and pool them between requests; a request
  # after the first in a session may ride an idle pooled connection instead of
  # paying a fresh TCP handshake to the origin. Explicit rather than relying on
  # the haproxy-version default (never before 2.5, safe from 2.5 on).
  http-reuse safe
  # Bind every server-side connection before connecting. haproxy then sets
  # SO_REUSEADDR on it, which is what lets a new frontend bind a port that one of
  # these connections happens to hold; without it the whole reload fails. The
  # port is still chosen at connect time (IP_BIND_ADDRESS_NO_PORT), so the
  # per-destination ephemeral pool is unchanged.
  source 0.0.0.0
#  option  httplog
  option  dontlognull
  timeout connect 10000
  timeout client  120000
  timeout server  120000
  maxconn 100000
  errorfile 400 /etc/haproxy/errors/400.http
  errorfile 403 /etc/haproxy/errors/403.http
  errorfile 408 /etc/haproxy/errors/408.http
  errorfile 500 /etc/haproxy/errors/500.http
  errorfile 502 /etc/haproxy/errors/502.http
  errorfile 503 /etc/haproxy/errors/503.http
  errorfile 504 /etc/haproxy/errors/504.http

frontend wwwhttp
  bind *:80
  option forwardfor except 127.0.0.0/8
  http-request add-header X-Forwarded-Proto http
  http-response add-header Access-Control-Expose-Headers '*' unless { res.hdr(Access-Control-Expose-Headers) -m found }
  http-after-response add-header Access-Control-Allow-Origin "*" unless { res.hdr(Access-Control-Allow-Origin) -m found }

  acl letsencrypt-acl path_beg /.well-known/acme-challenge/
  acl cloudflare-flux-acl path_beg /.well-known/pki-validation/
  redirect scheme https if !letsencrypt-acl !cloudflare-flux-acl
  use_backend letsencrypt-backend if letsencrypt-acl
  use_backend cloudflare-flux-backend if cloudflare-flux-acl
`;

const httpsPrefix = `
frontend wwwhttps
  # Log only the requests that went wrong: a 5xx, a timeout, a client or server
  # abort, a retry or a redispatch. Without this an app request that stalls
  # leaves no trace on the node at all. Successful requests (the bulk, roughly
  # 250k a day on a busy node) stay out of the log, so this adds a few MB a day.
  option httplog
  option dontlog-normal
  option forwardfor except 127.0.0.0/8
  http-response add-header Access-Control-Expose-Headers '*' unless { res.hdr(Access-Control-Expose-Headers) -m found }
  http-after-response add-header Access-Control-Allow-Origin "*" unless { res.hdr(Access-Control-Allow-Origin) -m found }

  # stats in /fluxstatistics publicly available
  stats enable
  stats hide-version
  stats uri     /fluxstatistics
  stats realm   Flux\\ Statistics

  # The SSL CRT file is a combination of the public certificate and the private key
`;

const httpsFdmApiPrefix = `
  # FDM API routing - only for this FDM's domain
  acl fdm-domain hdr(host) -i ${configGlobal.fdmAppDomain}
  acl fdm-api-path path_beg /api/
  use_backend fdm-api-backend if fdm-domain fdm-api-path
`;

// Let's Encrypt follows a redirect from port 80 to https, which Cloudflare's
// "Always Use HTTPS" sends, so ACME challenges, and the certificate service's
// probe for custom domains behind Cloudflare (domain/proxyProbe), are answered
// over https too. The backends are defined in every generated config.
const httpsCertificateRouting = `
  acl letsencrypt-acl path_beg /.well-known/acme-challenge/
  acl fdm-probe-path path /.well-known/pki-validation/fdm-probe
  use_backend letsencrypt-backend if letsencrypt-acl
  use_backend cloudflare-flux-backend if fdm-probe-path
`;

const certificatePrefix = '  bind *:443 ssl ';

const certificatesSuffix = ''; // 'ciphers kEECDH+aRSA+AES:kRSA+AES:+AES256:RC4-SHA:!kEDH:!LOW:!EXP:!MD5:!aNULL:!eNULL no-sslv3';

const h2Suffix = 'alpn h2,http/1.1';

const letsEncryptBackend = (() => {
  if (configGlobal.certRenewalPrimary) {
    return `backend letsencrypt-backend
  server letsencrypt 127.0.0.1:8787
`;
  }
  // Non-primary: proxy ACME challenges to the primary's certbot
  const primaryIP = getPrimaryIP();
  if (!primaryIP) {
    log.error('certRenewalPrimary is false but no primary IP found in hosts.ini. ACME challenges will fail.');
  }
  const target = primaryIP || '127.0.0.1';
  return `backend letsencrypt-backend
  server letsencrypt ${target}:8787
`;
})();

const cloudflareFluxBackend = `backend cloudflare-flux-backend
  server cloudflareflux 127.0.0.1:${configGlobal.server.port}
`;

const fdmApiBackend = `backend fdm-api-backend
  http-request set-path %[path,regsub(^/api/,/)]
  server fdm-api 127.0.0.1:${configGlobal.server.port}
`;

const forbiddenBackend = `backend forbidden-backend
  mode http
  http-request deny deny_status 403
`;
// Every certificate is loaded from the one directory; `domains` is not needed.
// eslint-disable-next-line no-unused-vars
function createCertificatesPaths(domains) {
  const path = `crt /etc/ssl/${configGlobal.certFolder}/ `;
  return path;
}

function generateAppsTCPSettings(tcpAppsMap) {
  let configs = '';
  for (const port of Object.keys(tcpAppsMap)) {
    if (+port === 443 || +port === 80) { // hot fix do not forward 80 and 443
      // eslint-disable-next-line no-continue
      continue;
    }
    const portConf = tcpAppsMap[port];
    const tempFrontend = `
frontend tcp_app_${port}
  bind 0.0.0.0:${port}
  mode tcp
  option tcplog
  option tcp-check
  tcp-request inspect-delay 5s
  ${+port === 25565 ? `tcp-request content lua.mc_handshake
  # tcp-request content reject if { var(txn.mc_proto) -m int 0 }
  tcp-request content accept if { var(txn.mc_proto) -m found }
  # tcp-request content reject if WAIT_END` : 'tcp-request content accept if { req_ssl_hello_type 1 }'}
${portConf.acls.join('\n')}
${portConf.usebackends.join('')}
${portConf.backends.join('\n')}`;

    configs = `${configs}\n\n${tempFrontend}`;
  }

  return configs;
}

function generateHaproxyConfig(acls, usebackends, domains, backends, redirects, tcpAppsMap = {}) {
  const tcpConfig = generateAppsTCPSettings(tcpAppsMap);
  const config = `
${haproxyPrefix}

${acls}
${usebackends}
${redirects}

${tcpConfig}

${httpsPrefix}${certificatePrefix}${createCertificatesPaths(domains)}${certificatesSuffix} ${h2Suffix}
${httpsFdmApiPrefix}${httpsCertificateRouting}

${acls}
${usebackends}
${redirects}

${backends}
${letsEncryptBackend}
${cloudflareFluxBackend}
${fdmApiBackend}
${forbiddenBackend}
`;
  return config;
}

function generateDomainBackend(app, mode) {
  let domainUsed = app.domain.split('.').join('');
  if (mode === 'tcp') {
    domainUsed += '_tcp_';
  }
  let domainBackend = `
backend ${domainUsed}backend
  mode ${mode}`;
  if (app.loadBalance) {
    domainBackend += app.loadBalance;
  } else if (mode !== 'tcp') {
    domainBackend += '\n  balance roundrobin';
    if (app.ips.length > 1) {
      domainBackend += '\n  cookie FDMSERVERID insert preserve indirect nocache maxlife 8h';
    }
  }
  if (app.headers) {
    // eslint-disable-next-line no-loop-func
    app.headers.forEach((header) => {
      domainBackend += `\n  ${header}`;
    });
  }
  // eslint-disable-next-line no-loop-func
  app.healthcheck.forEach((hc) => {
    domainBackend += `\n  ${hc}`;
  });
  for (const ip of app.ips) {
    if (!ip) {
      log.error('MISSING IP');
      log.error(ip);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (!ip.split(':')[0]) {
      log.error('INTERESTING IP');
      log.error(ip);
      // eslint-disable-next-line no-continue
      continue;
    }
    const a = ip.split(':')[0].split('.');
    if (!a) {
      log.error('STRANGE IP');
      log.error(ip);
      // eslint-disable-next-line no-continue
      continue;
    }

    if (app.ips[0] === ip) {
      if (app.timeout) {
        domainBackend += `\n  timeout http-request ${app.timeout}`;
      } else {
        domainBackend += '\n  timeout http-request 15s'; //  timeout connect 15s
      }
      if (app.timeout) {
        domainBackend += `\n  timeout server ${app.timeout}`;
      } else if (app.isRdata) {
        domainBackend += '\n  timeout server 20s';
      } else {
        domainBackend += '\n  timeout server 25s';
      }
      domainBackend += '\n  retries 3\n  retry-on conn-failure response-timeout empty-response 500\n  option redispatch 1';
    }

    const apiPort = ip.split(':')[1] || 16127;
    let cookieConfig = app.loadBalance || mode === 'tcp' ? '' : `cookie ${ip.split(':')[0]}:${app.port}`;
    const isCheck = app.check ? 'check ' : '';
    if (app.verifiedTls) {
      // A verified app (application/verifiedTls): TLS it verifies, never plain
      // and never `verify none`, on its configured port, and a server name and
      // cookie that do not give the instance's address away.
      const id = app.verifiedTls.ids.get(ip);
      const target = ip.includes('[') ? `${ip.split(']')[0]}]:${app.port}` : `${ip.split(':')[0]}:${app.port}`;
      const h2Config = app.enableH2 ? `${h2Suffix} ` : '';
      cookieConfig = app.loadBalance || mode === 'tcp' ? '' : `cookie ${id}`;
      domainBackend += `\n  server ${id} ${target} ${isCheck}${app.serverConfig} ${verifiedServerOptions(app.verifiedTls)} ${h2Config}${cookieConfig}`;
    } else if (ip.includes('[') && ip.includes(']')) { // ipv6 hardcoded
      const h2Config = app.enableH2 ? `${h2Suffix} ` : '';
      cookieConfig = app.loadBalance || mode === 'tcp' ? '' : `cookie ${ip.split('[')[1].split(']')[0]}${ip.split(']')[1]}`;
      domainBackend += `\n  server ${ip.split('[')[1].split(']')[0]} ${ip.split(']')[0]}]${ip.split(']')[1]} ${isCheck}${app.serverConfig} ssl verify none ${h2Config}${cookieConfig}`;
    } else if (app.ssl) {
      const h2Config = app.enableH2 ? `${h2Suffix} ` : '';
      domainBackend += `\n  server ${ip.split(':')[0]}:${apiPort} ${ip.split(':')[0]}:${app.port} ${isCheck}${app.serverConfig} ssl verify none ${h2Config}${cookieConfig}`;
    } else {
      domainBackend += `\n  server ${ip.split(':')[0]}:${apiPort} ${ip.split(':')[0]}:${app.port} ${isCheck}${app.serverConfig} ${cookieConfig}`;
    }

    domainBackend += ' inter 3s fall 2 rise 2 fastinter 500';
    if (app.isRdata) {
      if (app.ips[0] !== ip) {
        domainBackend += ' backup';
      }
    }
  }
  return domainBackend;
}

function generateMinecraftACLs(app) {
  const aclName = app.domain.split('.').join('');
  const appName = app.domain.split('.')[0];

  const nameLength = appName.length + 1;
  const domainLength = app.domain.length;
  return [
    `  acl ${aclName} var(txn.mc_host) -i -m dom ${app.domain}`,
    `  acl ${aclName} req.payload(4,${nameLength}) -m sub ${appName}.`,
    `  acl ${aclName} req.payload(5,${nameLength}) -m sub ${appName}.`,
    `  acl ${aclName} req.payload(7,${nameLength}) -m sub ${appName}.`,
    `  acl ${aclName} req.payload(8,${nameLength}) -m sub ${appName}.`,
    `  acl ${aclName} req.payload(1,${domainLength}) -m sub ${app.domain}`,
    `  acl ${aclName} req.payload(2,${domainLength}) -m sub ${app.domain}`,
    `  acl ${aclName} req.payload(3,${domainLength}) -m sub ${app.domain}`,
  ];
}

// verifiedTlsApps and cloudUiName are the config values of those names; see
// application/verifiedTls.
function createMainHaproxyConfig(ui, api, fluxIPs, uiPrimary, apiPrimary, cloudUi, cloudUiPrimary, verifiedTlsApps = configGlobal.verifiedTlsApps, cloudUiName = configGlobal.cloudUiName) {
  // With the cloud UI's app a verified app, its domains are served by the app
  // FDMs alone, over TLS they verify; this FDM would send them to every node's
  // UI port in plain HTTP, so it does not route them at all.
  const cloudUiVerified = resolveVerifiedTlsApps(verifiedTlsApps).has(String(cloudUiName).toLowerCase());
  const uiB = ui.split('.').join('');
  const apiB = api.split('.').join('');

  // Sort IPs for consistent ordering
  const sortedFluxIPs = [...fluxIPs].sort();

  // Create server mapping with IDENTICAL order and count
  const serverMapping = sortedFluxIPs.map((ip, index) => {
    const apiPort = ip.split(':')[1] || '16127';
    const uiPort = Number(apiPort) - 1;
    const baseHost = ip.split(':')[0];
    return {
      index: index + 1,
      baseHost,
      uiPort,
      apiPort,
      serverName: `server${index + 1}_${baseHost}`,
    };
  });

  // API backend with source-based load balancing (for session persistence)
  let apiBackend = `backend ${apiB}backend
    http-response set-header FLUXNODE %s
    mode http
    balance source
    # FAILOVER: Allow fallback to other servers if primary fails
    option redispatch
    # RETRY: Retry failed requests automatically
    retries 3
    # L7 retry when a pooled origin connection dies before any response byte
    # arrives (the keep-alive close race). POSTs are excluded: the origin may
    # have executed one before dying and haproxy must never replay it. Slow
    # responses (response-timeout) are deliberately not retried: replaying an
    # expensive request multiplies its cost.
    retry-on conn-failure empty-response
    http-request disable-l7-retry if METH_POST
    # Enhanced WebSocket support
    timeout tunnel 7200s
    timeout server 30s
    timeout connect 5s
    # WebSocket connection handling
    option http-keep-alive
    no option httpclose
    # Health check with faster detection of failed servers
    default-server check inter 10s fall 2 rise 3 maxconn 100`;

  // Roundrobin API backend for specific endpoints that need random distribution
  let apiRoundrobinBackend = `backend ${apiB}roundrobinbackend
    http-response set-header FLUXNODE %s
    http-response set-header X-Flux-Mode "Roundrobin"
    mode http
    balance roundrobin
    # FAILOVER: Allow fallback to other servers if primary fails
    option redispatch
    # RETRY: Retry failed requests automatically
    retries 3
    # L7 retry on the keep-alive close race, never replaying POSTs; see the
    # api backend above for the rationale
    retry-on conn-failure empty-response
    http-request disable-l7-retry if METH_POST
    # Enhanced WebSocket support
    timeout tunnel 7200s
    timeout server 120s
    timeout connect 5s
    # WebSocket connection handling
    option http-keep-alive
    no option httpclose
    # Health check with faster detection of failed servers
    default-server check inter 10s fall 2 rise 3 maxconn 100`;

  // UI backend with load balancing based on real client IP (CF-Connecting-IP)
  let uiBackend = `backend ${uiB}backend
    http-response set-header FLUXNODE %s
    mode http
    balance hdr(CF-Connecting-IP)
    # FAILOVER: Allow fallback when primary server fails
    option redispatch
    # RETRY: Retry failed requests
    retries 3
    # L7 retry on the keep-alive close race, never replaying POSTs; see the
    # api backend above for the rationale
    retry-on conn-failure empty-response
    http-request disable-l7-retry if METH_POST
    # Standard HTTP timeouts
    timeout server 30s
    timeout connect 5s
    # Health check with faster failure detection
    default-server check inter 10s fall 2 rise 3 maxconn 100`;

  for (const server of serverMapping) {
    uiBackend += `\n  server ${server.serverName} ${server.baseHost}:${server.uiPort} check`;
    apiBackend += `\n  server ${server.serverName} ${server.baseHost}:${server.apiPort} check`;
    apiRoundrobinBackend += `\n  server ${server.serverName} ${server.baseHost}:${server.apiPort} check`;
  }

  const redirects = '  http-request redirect code 301 location https://cloud.runonflux.com/dashboards/overview if { hdr(host) -i dashboard.zel.network }\n\n';

  // Enhanced ACLs with WebSocket detection and specific endpoint detection
  const specificEndpointsAcl = `  acl is_sticky_endpoint path_beg /id/loginphrase
  acl is_sticky_endpoint path_beg /id/emergencyphrase
  acl is_sticky_endpoint path_beg /id/providesign
  acl is_sticky_endpoint path_beg /id/verifylogin\n`;

  // ACLs for endpoints that should use roundrobin
  const roundrobinEndpointsAcl = `  acl is_roundrobin_endpoint path_beg apps/calculatefiatandfluxprice
  acl is_roundrobin_endpoint path_beg /apps/verifyappregistrationspecifications
  acl is_roundrobin_endpoint path_beg /apps/verifyappupdatespecifications
  acl is_roundrobin_endpoint path_beg /apps/appregister
  acl is_roundrobin_endpoint path_beg /apps/appupdate
  acl is_roundrobin_endpoint path_beg /apps/temporarymessages
  acl is_roundrobin_endpoint path_beg /apps/location
  acl is_roundrobin_endpoint path_beg /apps/testappinstall\n`;

  const webSocketAcl = `  acl is_websocket hdr(connection) -i upgrade
  acl is_websocket_upgrade hdr(upgrade) -i websocket\n`;

  const uiAcl = `  acl ${uiB} hdr(host) ${ui}\n`;
  const apiAcl = `  acl ${apiB} hdr(host) ${api}\n`;
  let acls = specificEndpointsAcl + roundrobinEndpointsAcl + webSocketAcl + uiAcl + apiAcl;

  if (uiPrimary) {
    const uiPrimaryAcl = `  acl ${uiB} hdr(host) ${uiPrimary}\n`;
    acls += uiPrimaryAcl;
  }
  if (apiPrimary) {
    const apiPrimaryAcl = `  acl ${apiB} hdr(host) ${apiPrimary}\n`;
    acls += apiPrimaryAcl;
  }
  if (cloudUiVerified) {
    reportOnce('info', `Not routing ${[cloudUi, cloudUiPrimary].filter(Boolean).join(' and ')}: ${cloudUiName} is a verified app (verifiedTlsApps), served by the app FDMs`);
  } else {
    // Cloud UI uses same backend as home UI
    const cloudUiAcl = `  acl ${uiB} hdr(host) ${cloudUi}\n`;
    acls += cloudUiAcl;
    if (cloudUiPrimary) {
      const cloudUiPrimaryAcl = `  acl ${uiB} hdr(host) ${cloudUiPrimary}\n`;
      acls += cloudUiPrimaryAcl;
    }
  }

  // Enhanced routing with roundrobin endpoints getting priority
  const wsBackendUse = `  use_backend ${apiB}backend if is_websocket ${apiB}\n`;
  const roundrobinBackendUse = `  use_backend ${apiB}roundrobinbackend if ${apiB} is_roundrobin_endpoint\n`;
  const uiBackendUse = `  use_backend ${uiB}backend if ${uiB}\n`;
  const apiBackendUse = `  use_backend ${apiB}backend if ${apiB}\n`;

  const usebackends = wsBackendUse + roundrobinBackendUse + uiBackendUse + apiBackendUse;
  const backends = `${uiBackend}\n\n${apiBackend}\n\n${apiRoundrobinBackend}`;
  const urls = [ui, api, 'dashboard.zel.network', uiPrimary, apiPrimary, cloudUi, cloudUiPrimary];

  return generateHaproxyConfig(acls, usebackends, urls, backends, redirects, {});
}

const RENDERABLE_DOMAIN = /^[a-z0-9][a-z0-9._-]*$/;
const PORT = /^\d{1,5}$/;
const BRACKETED_IPV6 = /^\[([^\]]+)\]:(\d{1,5})$/;

function isPort(value) {
  return PORT.test(String(value)) && +value >= 1 && +value <= 65535;
}

/**
 * Whether `ip` is an address generateDomainBackend renders as given:
 * `a.b.c.d`, `a.b.c.d:port` or `[ipv6]:port`.
 */
function isRenderableIp(ip) {
  if (typeof ip !== 'string') return false;
  const v6 = BRACKETED_IPV6.exec(ip);
  if (v6) return net.isIPv6(v6[1]) && isPort(v6[2]);
  const [host, port, ...rest] = ip.split(':');
  return rest.length === 0 && net.isIPv4(host) && (port === undefined || isPort(port));
}

/**
 * Why an entry cannot be written into the config, or null when it can. Every
 * spec-derived value the template interpolates is checked here, so one bad
 * entry is left out on its own instead of making `haproxy -c` refuse the whole
 * config.
 *
 * @param {Object} app one configured-app entry
 * @returns {string|null}
 */
function entryProblem(app) {
  if (typeof app.domain !== 'string' || !RENDERABLE_DOMAIN.test(app.domain)) return 'domain';
  if (!isPort(app.port)) return 'port';
  if (app.timeout && !isHaproxyTimeout(app.timeout)) return 'timeout';
  if (!Array.isArray(app.ips)) return 'ips';
  return null;
}

/**
 * The entries that can be written into the config, each with only the ips
 * that can be. Everything left out is logged.
 *
 * @param {Object[]} appConfig
 * @returns {Object[]}
 */
function renderableEntries(appConfig) {
  const renderable = [];
  for (const app of appConfig) {
    const problem = entryProblem(app);
    if (problem) {
      log.error(`Leaving ${app.name} out of the haproxy config: invalid ${problem} ${JSON.stringify(String(app[problem]).slice(0, 300))}`);
    } else {
      const ips = app.ips.filter((ip) => ip && isRenderableIp(ip));
      app.ips.filter((ip) => ip && !isRenderableIp(ip)).forEach((ip) => {
        log.error(`Leaving ${JSON.stringify(String(ip).slice(0, 300))} out of the haproxy backend of ${app.name}: invalid ip`);
      });
      renderable.push(ips.length === app.ips.length ? app : { ...app, ips });
    }
  }
  return renderable;
}

// appConfig is an array of object of domain, port, ips. verifiedTlsApps is the
// config value of that name; see application/verifiedTls.
function createAppsHaproxyConfig(appConfig, verifiedTlsApps = configGlobal.verifiedTlsApps) {
  const verified = resolveVerifiedTlsApps(verifiedTlsApps);
  let backends = '';
  let acls = '';
  let usebackends = '';
  acls += '  acl forbiddenacl hdr(host) racecoursejebelali.com\n';
  acls += '  acl forbiddenacl hdr(host) www.racecoursejebelali.com\n';
  acls += '  acl forbiddenacl hdr(host) sofiteldowntown.com\n';
  acls += '  acl forbiddenacl hdr(host) www.sofiteldowntown.com\n';
  acls += '  acl forbiddenacl hdr(host) livelo.digitaisx.mov\n';
  acls += '  acl forbiddenacl hdr(host) www.livelo.digitaisx.mov\n';
  acls += '  acl forbiddenacl hdr(host) acessobonus.com\n';
  acls += '  acl forbiddenacl hdr_end(host) .acessobonus.com\n';
  acls += '  acl forbiddenacl hdr(host) seuaplicativoweb.top\n';
  acls += '  acl forbiddenacl hdr_end(host) .seuaplicativoweb.top\n';
  acls += '  acl forbiddenacl hdr(host) resgatevantagem.com\n';
  acls += '  acl forbiddenacl hdr_end(host) .resgatevantagem.com\n';
  acls += '  acl forbiddenacl path_beg -i /product/litty-cat-thc-bars-1000mg\n';
  usebackends += '  use_backend forbidden-backend if forbiddenacl\n';
  const domains = [];
  const seenApps = {};
  const tcpAppsMap = {};
  for (const app of applyVerifiedTls(renderableEntries(appConfig), verified)) {
    if (domains.includes(app.domain)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    if (app.appName in seenApps) {
      domains.push(app.domain);
      acls += `  acl ${seenApps[app.appName]} hdr(host) ${app.domain}\n`;
    } else if (!matchRule(app.name.toLowerCase(), configGlobal.minecraftApps)) { // minecraftApps: TCP frontend only
      const domainUsed = app.domain.split('.').join('');
      if (usebackends.includes(`  use_backend ${domainUsed}backend if ${domainUsed}\n`)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const domainBackend = generateDomainBackend(app, 'http');
      backends = `${backends + domainBackend}\n\n`;
      domains.push(app.domain);
      acls += `  acl ${domainUsed} hdr(host) ${app.domain}\n`;
      usebackends += `  use_backend ${domainUsed}backend if ${domainUsed}\n`;
      seenApps[app.appName] = domainUsed;
    }
    if (app.mode === 'tcp') {
      log.debug(`TCP APP: ${app.name}`);
      // also configure tcp
      const domainUsed = app.domain.split('.').join('');
      const { port } = app;
      if (!(port in tcpAppsMap)) {
        tcpAppsMap[port] = {
          acls: [],
          usebackends: [],
          backends: [],
        };
      }

      const tempMinecraftACLs = generateMinecraftACLs(app);
      const domainBackend = generateDomainBackend(app, 'tcp');
      if (!tcpAppsMap[port].usebackends.length) {
        tcpAppsMap[port].usebackends.push(`  default_backend ${domainUsed}_tcp_backend\n`);
      }
      if (!tcpAppsMap[port].backends.length) {
        tcpAppsMap[port].backends.push(domainBackend);
      }
      tcpAppsMap[port].acls = tcpAppsMap[port].acls.concat(tempMinecraftACLs);
      const aclName = app.domain.split('.').join('');
      tcpAppsMap[port].acls.push(`  acl ${aclName} req.ssl_sni -i ${app.domain}`);
      tcpAppsMap[port].usebackends.push(`  use_backend ${domainUsed}_tcp_backend if ${domainUsed}\n`);
      if (!tcpAppsMap[port].backends.includes(domainBackend)) {
        tcpAppsMap[port].backends.push(domainBackend);
      }
    }
  }
  const redirects = '';

  return generateHaproxyConfig(acls, usebackends, domains, backends, redirects, tcpAppsMap);
}

async function writeConfig(configName, data) {
  await fs.writeFile(configName, data);
}

async function checkConfig(configName) {
  const response = await cmdAsync(`sudo haproxy -f ${configName} -c`);
  const configOK = (response.includes('Configuration file is valid') || response.includes('Warnings were found.'));
  return configOK;
}

async function cleanupBrokenCerts() {
  const certDir = `/etc/ssl/${configGlobal.certFolder}`;
  try {
    const files = await fs.readdir(certDir);
    for (const file of files) {
      const filePath = `${certDir}/${file}`;
      if (!file.endsWith('.pem')) {
        log.info(`Removing non-.pem file from cert directory: ${filePath}`);
        // eslint-disable-next-line no-await-in-loop
        await fs.unlink(filePath);
        // eslint-disable-next-line no-continue
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const stat = await fs.stat(filePath);
      if (stat.size === 0) {
        log.info(`Removing empty cert file: ${filePath}`);
        // eslint-disable-next-line no-await-in-loop
        await fs.unlink(filePath);
      }
    }
  } catch (error) {
    log.warn(`Error cleaning cert directory: ${error.message}`);
  }
}

function publishFailed(reason, detail) {
  consecutivePublishFailures += 1;
  log.error(`Haproxy not updated (${consecutivePublishFailures} in a row): ${detail}`);
  alerts.raise('haproxy-reload', detail, { afterCount: configGlobal.guards.reload.alertAfterFailures });
  return { ok: false, reason };
}

/**
 * Validates, writes and reloads a config, and reports whether haproxy is now
 * serving it. `lastHaproxyConfig` is the config a verified reload loaded, so a
 * config whose reload failed is reloaded again on the next call rather than
 * skipped as unchanged.
 *
 * @param {string} dataToWrite
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function restartProxy(dataToWrite) {
  await writeConfig(TEMP_HAPROXY_CONFIG, dataToWrite);
  await cleanupBrokenCerts();
  const isConfigOk = await checkConfig(TEMP_HAPROXY_CONFIG);
  if (!isConfigOk) {
    return publishFailed('invalid-config', 'generated config failed `haproxy -c`; not reloading');
  }
  if (lastHaproxyConfig === dataToWrite) {
    log.info('Haproxy config is the same as last time. Not restarting.');
    return { ok: true };
  }
  await writeConfig(HAPROXY_CONFIG, dataToWrite);
  const execCreateStateFile = 'echo "show servers state" | sudo socat /run/haproxy/admin.sock - > /tmp/server-state';
  await cmdAsync(execCreateStateFile);

  const { reload } = configGlobal.guards;
  const result = await reloadAndVerify({
    run: cmdAsync,
    sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
    now: Date.now,
    timeoutMs: reload.verifyTimeoutMs,
    pollMs: reload.pollMs,
  });

  if (!result.ok) return publishFailed('reload-failed', formatFailure(result));

  lastHaproxyConfig = dataToWrite;
  consecutivePublishFailures = 0;
  alerts.resolve('haproxy-reload', `worker ${result.pid} serving the current config`);
  log.info(`Haproxy reloaded, worker ${result.pid}`);
  return { ok: true };
}

module.exports = {
  createMainHaproxyConfig,
  createAppsHaproxyConfig,
  renderableEntries,
  restartProxy,
};
