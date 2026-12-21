/* eslint-disable func-names */
const chai = require('chai');
const issueBackoff = require('../src/services/domain/issueBackoff');

const { expect } = chai;

const HOUR = 60 * 60 * 1000;

describe('issueBackoff', () => {
  const domains = ['a.example.com', 'b.example.com', 'c.example.com'];

  beforeEach(() => {
    domains.forEach((d) => issueBackoff.recordSuccess(d));
  });

  describe('getCooldownMs', () => {
    it('waits 1h after the first failure and 6h after the second', () => {
      expect(issueBackoff.getCooldownMs(1)).to.equal(HOUR);
      expect(issueBackoff.getCooldownMs(2)).to.equal(6 * HOUR);
    });

    it('caps at 24h', () => {
      expect(issueBackoff.getCooldownMs(3)).to.equal(24 * HOUR);
      expect(issueBackoff.getCooldownMs(50)).to.equal(24 * HOUR);
    });

    it('does not wait without a failure', () => {
      expect(issueBackoff.getCooldownMs(0)).to.equal(0);
    });
  });

  describe('shouldTry', () => {
    it('tries a domain that never failed', () => {
      expect(issueBackoff.shouldTry('never.example.com')).to.equal(true);
    });

    it('waits an hour after one failure, then tries again', () => {
      const t0 = 1000000;
      issueBackoff.recordFailure('a.example.com', t0);
      expect(issueBackoff.shouldTry('a.example.com', t0 + 15 * 60 * 1000)).to.equal(false);
      expect(issueBackoff.shouldTry('a.example.com', t0 + HOUR)).to.equal(true);
    });

    it('waits a day after repeated failures', () => {
      const t0 = 1000000;
      issueBackoff.recordFailure('b.example.com', t0);
      issueBackoff.recordFailure('b.example.com', t0);
      issueBackoff.recordFailure('b.example.com', t0);
      expect(issueBackoff.shouldTry('b.example.com', t0 + 23 * HOUR)).to.equal(false);
      expect(issueBackoff.shouldTry('b.example.com', t0 + 24 * HOUR)).to.equal(true);
    });

    it('forgets a domain after a success', () => {
      issueBackoff.recordFailure('c.example.com');
      expect(issueBackoff.shouldTry('c.example.com')).to.equal(false);
      issueBackoff.recordSuccess('c.example.com');
      expect(issueBackoff.shouldTry('c.example.com')).to.equal(true);
    });
  });
});
