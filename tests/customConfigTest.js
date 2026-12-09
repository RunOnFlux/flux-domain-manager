const chai = require('chai');
const { getCustomConfigs } = require('../src/services/application/custom');
const haproxyTemplate = require('../src/services/haproxyTemplate');

const { expect } = chai;

const httpCheck = ['option httpchk', 'http-check send meth GET uri /', 'http-check expect rstatus ^[234]'];

describe('getCustomConfigs', () => {
  const neshapersist3 = {
    name: 'neshapersist3',
    version: 8,
    compose: [
      { name: 'neshapersist', ports: [5000, 16379] },
      { name: 'nftdashboard', ports: [6500] },
    ],
  };

  it('matches a compose port by <port>.<app> when the component name is unknown', () => {
    const configs = getCustomConfigs(neshapersist3);
    expect(configs[0].healthcheck).to.deep.equal(httpCheck);
    expect(configs[0].mode).to.equal('http');
    expect(configs[0].check).to.equal(true);
  });

  it('leaves the app\'s other ports on the TCP check', () => {
    const configs = getCustomConfigs(neshapersist3);
    expect(configs[1].healthcheck).to.deep.equal([]);
    expect(configs[2].healthcheck).to.deep.equal([]);
  });

  it('keeps matching by <port>.<component>.<app>', () => {
    const configs = getCustomConfigs({
      name: 'bitcoinnode',
      version: 4,
      compose: [{ name: 'btcnode', ports: [8332] }],
    });
    expect(configs[0].mode).to.equal('tcp');
  });

  it('does not apply an app-level key to another app on the same port', () => {
    const configs = getCustomConfigs({
      name: 'someotherapp',
      version: 8,
      compose: [{ name: 'neshapersist', ports: [5000] }],
    });
    expect(configs[0].healthcheck).to.deep.equal([]);
  });

  it('renders the HTTP check into the neshapersist3 backend', () => {
    const [custom] = getCustomConfigs(neshapersist3);
    const generated = haproxyTemplate.createAppsHaproxyConfig([{
      ...custom,
      name: 'neshapersist3',
      appName: 'neshapersist3_5000',
      domain: 'neshapersist3.app.runonflux.io',
      port: 5000,
      ips: ['46.138.245.21:16157', '82.66.80.142:16127', '109.247.190.55:16167'],
    }]);
    const backend = generated.split('\nbackend neshapersist3apprunonfluxiobackend')[1].split('\nbackend ')[0];
    httpCheck.forEach((line) => expect(backend).to.include(`\n  ${line}`));
    expect(backend).to.include('46.138.245.21:5000 check');
  });
});
