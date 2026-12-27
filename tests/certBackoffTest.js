/* eslint-disable func-names */
const chai = require('chai');
const { DOMAIN_TYPE } = require('../src/services/constants');
const { createCertificateOperations } = require('../src/services/domain/cert');
const { MAX_COOLDOWN_MS, cooldownMs, createCertBackoff } = require('../src/services/domain/certBackoff');

const { expect } = chai;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const PASS_INTERVAL = 15 * MINUTE;

describe('certBackoff', () => {
  function harness() {
    let clock = 5_000;
    const backoff = createCertBackoff({ now: () => clock });
    return { backoff, advance: (ms) => { clock += ms; } };
  }

  it('waits longer after each failure in a row, up to a day', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 50].map(cooldownMs)).to.deep.equal(
      [0, 1 * HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 16 * HOUR, 24 * HOUR, 24 * HOUR, 24 * HOUR],
    );
    expect(MAX_COOLDOWN_MS).to.equal(24 * HOUR);
  });

  it('lets a domain that has not failed be asked for', () => {
    const { backoff } = harness();
    expect(backoff.mayRequest('a.example.com')).to.equal(true);
    expect(backoff.size()).to.equal(0);
  });

  it('holds a failed domain back for exactly its wait', () => {
    const { backoff, advance } = harness();
    expect(backoff.recordFailure('a.example.com')).to.deep.equal({ failures: 1, retryInMs: 1 * HOUR });
    expect(backoff.mayRequest('a.example.com')).to.equal(false);
    advance(1 * HOUR - 1);
    expect(backoff.mayRequest('a.example.com')).to.equal(false);
    advance(1);
    expect(backoff.mayRequest('a.example.com')).to.equal(true);
  });

  it('measures each wait from the latest failure', () => {
    const { backoff, advance } = harness();
    backoff.recordFailure('a.example.com');
    advance(3 * HOUR);
    expect(backoff.recordFailure('a.example.com')).to.deep.equal({ failures: 2, retryInMs: 2 * HOUR });
    advance(2 * HOUR - 1);
    expect(backoff.mayRequest('a.example.com')).to.equal(false);
    advance(1);
    expect(backoff.mayRequest('a.example.com')).to.equal(true);
  });

  it('forgets a domain on success, so its next failure waits an hour again', () => {
    const { backoff } = harness();
    backoff.recordFailure('a.example.com');
    backoff.recordFailure('a.example.com');
    backoff.recordSuccess('a.example.com');
    expect(backoff.mayRequest('a.example.com')).to.equal(true);
    expect(backoff.size()).to.equal(0);
    expect(backoff.recordFailure('a.example.com')).to.deep.equal({ failures: 1, retryInMs: 1 * HOUR });
  });

  it('keeps domains apart', () => {
    const { backoff } = harness();
    backoff.recordFailure('a.example.com');
    expect(backoff.mayRequest('b.example.com')).to.equal(true);
    expect(backoff.size()).to.equal(1);
  });
});

describe('the certificate pass', () => {
  // A pass over domains whose state the test sets: `days` left on a domain's
  // certificate (absent = no certificate), `reaching` the group or not, and
  // `refused` by the certificate authority or not.
  function harness({ days = {}, reaching = [], refused = [] } = {}) {
    let clock = 0;
    const requests = [];
    const reachChecks = [];
    const state = { days: { ...days }, refused: new Set(refused) };
    const operations = createCertificateOperations({
      certificatePresent: async (domain) => domain in state.days,
      daysRemaining: async (domain) => state.days[domain] ?? null,
      reachesGroup: async (domain) => {
        reachChecks.push(domain);
        return reaching.includes(domain);
      },
      obtain: async (domain) => {
        requests.push(domain);
        if (state.refused.has(domain)) throw new Error('Some challenges have failed.');
        state.days[domain] = 90;
      },
      backoff: createCertBackoff({ now: () => clock }),
    });
    return {
      requests,
      reachChecks,
      state,
      advance: (ms) => { clock += ms; },
      pass: (domains) => operations.executeCertificateOperations(domains, DOMAIN_TYPE.CUSTOM, 'fdm-fn-1-1.runonflux.io', '5.39.57.42'),
    };
  }

  it('renews a certificate with under 30 days left and reports a certificate written', async () => {
    const { pass, requests } = harness({ days: { 'due.example.com': 12, 'fresh.example.com': 60 } });
    expect(await pass(['due.example.com', 'fresh.example.com'])).to.deep.equal({ success: true, certsChanged: true });
    expect(requests).to.deep.equal(['due.example.com']);
  });

  it('reports no certificate written when the only request was refused', async () => {
    const { pass, requests } = harness({ days: { 'dead.example.com': 3 }, refused: ['dead.example.com'] });
    expect(await pass(['dead.example.com'])).to.deep.equal({ success: true, certsChanged: false });
    expect(requests).to.deep.equal(['dead.example.com']);
  });

  it('does not ask again for a refused renewal on the passes that follow, until an hour has gone', async () => {
    const { pass, requests, advance } = harness({ days: { 'dead.example.com': 3 }, refused: ['dead.example.com'] });
    await pass(['dead.example.com']);
    for (let i = 0; i < 3; i += 1) {
      advance(PASS_INTERVAL);
      // eslint-disable-next-line no-await-in-loop
      expect(await pass(['dead.example.com'])).to.deep.equal({ success: true, certsChanged: false });
    }
    expect(requests).to.have.lengthOf(1);
    advance(PASS_INTERVAL);
    await pass(['dead.example.com']);
    expect(requests).to.have.lengthOf(2);
  });

  it('asks for a domain that stays refused 34 times in 30 days of 15-minute passes', async () => {
    const { pass, requests, advance } = harness({ days: { 'dead.example.com': 3 }, refused: ['dead.example.com'] });
    const passes = (30 * 24 * HOUR) / PASS_INTERVAL;
    for (let i = 0; i < passes; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await pass(['dead.example.com']);
      advance(PASS_INTERVAL);
    }
    expect(passes).to.equal(2880);
    expect(requests).to.have.lengthOf(34);
  });

  it('renews on the first pass once the authority accepts, and starts from an hour if it fails later', async () => {
    const {
      pass, requests, advance, state,
    } = harness({ days: { 'back.example.com': 3 }, refused: ['back.example.com'] });
    await pass(['back.example.com']);
    advance(1 * HOUR);
    await pass(['back.example.com']);
    state.refused.delete('back.example.com');
    advance(2 * HOUR);
    expect(await pass(['back.example.com'])).to.deep.equal({ success: true, certsChanged: true });
    expect(requests).to.have.lengthOf(3);

    state.days['back.example.com'] = 10;
    state.refused.add('back.example.com');
    await pass(['back.example.com']);
    advance(1 * HOUR);
    await pass(['back.example.com']);
    expect(requests).to.have.lengthOf(5);
  });

  it('keeps renewing other domains while one is held back', async () => {
    const {
      pass, requests, advance, state,
    } = harness({ days: { 'dead.example.com': 3, 'other.example.com': 40 }, refused: ['dead.example.com'] });
    await pass(['dead.example.com', 'other.example.com']);
    expect(requests).to.deep.equal(['dead.example.com']);
    state.days['other.example.com'] = 29;
    advance(PASS_INTERVAL);
    expect(await pass(['dead.example.com', 'other.example.com'])).to.deep.equal({ success: true, certsChanged: true });
    expect(requests).to.deep.equal(['dead.example.com', 'other.example.com']);
  });

  it('holds back a refused first certificate too, without checking again whether the domain reaches the group', async () => {
    const {
      pass, requests, reachChecks, advance,
    } = harness({ reaching: ['new.example.com'], refused: ['new.example.com'] });
    expect(await pass(['new.example.com'])).to.deep.equal({ success: true, certsChanged: false });
    advance(PASS_INTERVAL);
    await pass(['new.example.com']);
    expect(requests).to.deep.equal(['new.example.com']);
    expect(reachChecks).to.deep.equal(['new.example.com']);
    advance(1 * HOUR);
    await pass(['new.example.com']);
    expect(requests).to.have.lengthOf(2);
  });

  it('asks for nothing when a domain without a certificate does not reach the group', async () => {
    const { pass, requests } = harness();
    expect(await pass(['elsewhere.example.org'])).to.deep.equal({ success: true, certsChanged: false });
    expect(requests).to.deep.equal([]);
  });
});
