'use strict';

// below this number of credits left, the adapter makes no more API calls until the cycle ends
const CREDIT_RESERVE = 20;

/**
 * @typedef {object} Credits API credit balance of the developer account
 * @property {number|null} left credits left until calls are blocked, null without a credit cap
 * @property {number|null} allocated credits of the billing cycle, null without a credit cap
 * @property {number} consumed credits used in the billing cycle
 * @property {string} tier plan of the account
 * @property {string} cycleEnd end of the billing cycle (UTC), credits renew then
 * @property {string|null} projectedDepletion day the credits run out at the current rate of use
 */

/**
 * @typedef {'normal'|'noPowerFlow'|'paused'} CreditMode
 *   normal: all calls; noPowerFlow: credits would run out before the cycle ends;
 *   paused: credits (almost) used up, no calls until the cycle ends
 */

/**
 * Converts the response of `GET /accounts/credits`.
 *
 * @param {Record<string, unknown>|null|undefined} data response
 * @returns {Credits|null} null if the response contains no credit balance
 */
function parseCredits(data) {
    if (!data || typeof data.consumed !== 'number' || typeof data.cycleEnd !== 'string') {
        return null;
    }
    const number = v => (typeof v === 'number' ? v : null);
    const hardCap = number(data.hardCap);
    return {
        left: hardCap !== null ? Math.max(hardCap - data.consumed, 0) : number(data.remaining),
        allocated: number(data.allocated),
        consumed: data.consumed,
        tier: typeof data.tier === 'string' ? data.tier : '',
        cycleEnd: data.cycleEnd,
        projectedDepletion: typeof data.projectedDepletionDate === 'string' ? data.projectedDepletionDate : null,
    };
}

/**
 * Decides which calls the credits allow.
 *
 * @param {Credits} credits credit balance
 * @returns {CreditMode} calls to make
 */
function creditMode(credits) {
    if (credits.left !== null && credits.left <= CREDIT_RESERVE) {
        return 'paused';
    }
    // both are days in UTC; the credits renew at the start of the cycle end day
    if (credits.projectedDepletion && credits.projectedDepletion < credits.cycleEnd.slice(0, 10)) {
        return 'noPowerFlow';
    }
    return 'normal';
}

module.exports = {
    CREDIT_RESERVE,
    parseCredits,
    creditMode,
};
