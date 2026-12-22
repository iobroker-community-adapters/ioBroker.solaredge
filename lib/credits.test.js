'use strict';

const { expect } = require('chai');
const { parseCredits, creditMode } = require('./credits');

// free tier example, shaped like the examples of the API documentation
const response = (changes = {}) => ({
    tier: 'FREE',
    allocated: 2000,
    consumed: 800,
    remaining: 1200,
    overageEnabled: false,
    overage: 0,
    hardCap: 2000,
    cycleStart: '2026-12-01T00:00:00Z',
    cycleEnd: '2027-01-01T00:00:00Z',
    lastConsumptionDate: '2026-12-22',
    projectedDepletionDate: '2027-01-15',
    ...changes,
});

describe('credits', () => {
    describe('parseCredits', () => {
        it('takes the credits left from hardCap', () => {
            expect(parseCredits(response({ overageEnabled: true, hardCap: 3000 }))).to.deep.equal({
                left: 2200,
                allocated: 2000,
                consumed: 800,
                tier: 'FREE',
                cycleEnd: '2027-01-01T00:00:00Z',
                projectedDepletion: '2027-01-15',
            });
        });
        it('has no credits left without a credit cap', () => {
            const credits = parseCredits(
                response({ allocated: null, remaining: null, hardCap: null, projectedDepletionDate: null }),
            );
            expect(credits?.left).to.equal(null);
            expect(credits?.allocated).to.equal(null);
            expect(credits?.projectedDepletion).to.equal(null);
        });
        it('never returns negative credits', () => {
            expect(parseCredits(response({ consumed: 2003, remaining: 0 }))?.left).to.equal(0);
        });
        it('returns null without a credit balance', () => {
            expect(parseCredits(null)).to.equal(null);
            expect(parseCredits({ message: 'Not Found' })).to.equal(null);
        });
    });

    describe('creditMode', () => {
        const mode = changes => creditMode(/** @type {any} */ (parseCredits(response(changes))));
        it('makes all calls while the credits last the cycle', () => {
            expect(mode({})).to.equal('normal');
            expect(mode({ projectedDepletionDate: '2027-01-01' })).to.equal('normal');
            expect(mode({ projectedDepletionDate: null })).to.equal('normal');
        });
        it('drops power flow if the credits run out before the cycle ends', () => {
            expect(mode({ projectedDepletionDate: '2026-12-31' })).to.equal('noPowerFlow');
        });
        it('pauses when the credits are used up', () => {
            expect(mode({ consumed: 1980, remaining: 20 })).to.equal('paused');
            expect(mode({ consumed: 1979, remaining: 21, projectedDepletionDate: '2026-12-23' })).to.equal(
                'noPowerFlow',
            );
        });
        it('never pauses without a credit cap', () => {
            expect(mode({ allocated: null, remaining: null, hardCap: null, projectedDepletionDate: null })).to.equal(
                'normal',
            );
        });
    });
});
