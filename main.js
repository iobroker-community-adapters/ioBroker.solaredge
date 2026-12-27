'use strict';

/*
 * Solaredge Monitoring
 * github.com/92lleo/ioBroker.solaredge
 *
 * (c) 2019-2023 Leonhard Kuenzler (MIT)
 *
 * Created with @iobroker/create-adapter v1.18.0
 */

const utils = require('@iobroker/adapter-core');
const axios = require('axios');
const { SolarEdgeAuth, AuthError, describeError, extractSiteId } = require('./lib/auth');
const { formatDate, convertToWh, parsePowerFlow } = require('./lib/helpers');
const {
    dayKey,
    startOfDay,
    quarterWindowStart,
    mergeQuarters,
    sumQuarters,
    currentPower,
    monthAndYear,
    isDaylight,
} = require('./lib/energy');
const { parseCredits, creditMode } = require('./lib/credits');
const adapterName = require('./package.json').name.split('.')[1];

/**
 * The adapter instance
 *
 * @type {ioBroker.Adapter}
 */
let adapter;
let siteid;

// today's quarter hour energy values, kept between the scheduled runs
const CACHE_STATE = 'info.energyToday';
// month, year and lifetime energy until midnight
const BASE_STATE = 'info.energyBase';
const API_URL = 'https://monitoringapi.solaredge.com/v2';

/**
 * @typedef {object} BaseValues month, year and lifetime energy until midnight in Wh
 * @property {string} date day the values were fetched (local date)
 * @property {number} month energy of this month
 * @property {number} year energy of this year
 * @property {number|null} lifetime lifetime energy, null if not available
 */

/** @typedef {{date: string, quarters: Record<string, number>}} QuarterCache today's quarter hour energy */

/**
 * Starts the adapter instance
 *
 * @param {Partial<utils.AdapterOptions>} [options] options from js-controller
 */
function startAdapter(options) {
    // Create the adapter and define its methods
    return (adapter = utils.adapter({
        ...options,
        name: adapterName,
        ready: main, // Main method defined below for readability
    }));
}

/**
 * Builds a query string; dates are formatted as local time with offset.
 *
 * @param {Record<string, string|Date>} params query parameters
 * @returns {string} URL encoded query string
 */
function query(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        search.append(key, value instanceof Date ? formatDate(value) : value);
    }
    return search.toString();
}

/**
 * GET request against the v2 API. Retries once with a fresh access token on 401.
 *
 * @param {InstanceType<typeof SolarEdgeAuth>} auth provides the auth header
 * @param {string} url request URL
 * @returns {Promise<import('axios').AxiosResponse>} response
 */
async function apiGet(auth, url) {
    const request = async () => {
        const response = await axios(url, { headers: await auth.getHeaders(), timeout: 15 * 1000 });
        adapter.log.debug(`GET ${url.replace(/^.*\/v2/, '')}: ${JSON.stringify(response.data)}`);
        return response;
    };
    try {
        return await request();
    } catch (error) {
        if (error.response && error.response.status === 401 && (await auth.invalidateAccessToken())) {
            adapter.log.debug('Access token rejected, refreshing');
            return await request();
        }
        throw error;
    }
}

/**
 * Creates the state `<siteid>.<name>` if it does not exist yet.
 *
 * @param {string} name state name below the site channel
 * @param {ioBroker.StateCommon} common common part of the state object
 */
async function createState(name, common) {
    await adapter.setObjectNotExistsAsync(`${siteid}.${name}`, { type: 'state', common, native: {} });
}

/**
 * @param {string} id state id
 * @returns {Promise<unknown>} parsed JSON value of the state, null if not set or invalid
 */
async function readJsonState(id) {
    try {
        const state = await adapter.getStateAsync(id);
        return state && state.val ? JSON.parse(String(state.val)) : null;
    } catch {
        return null;
    }
}

/**
 * @param {string} id state id
 * @param {object} value value to store as JSON
 */
async function writeJsonState(id, value) {
    await adapter.setStateAsync(id, JSON.stringify(value), true);
}

/**
 * @returns {Promise<[number|undefined, number|undefined]>} latitude and longitude from the system settings
 */
async function getLocation() {
    try {
        const config = await adapter.getForeignObjectAsync('system.config');
        const latitude = parseFloat(String(config?.common?.latitude));
        const longitude = parseFloat(String(config?.common?.longitude));
        if (!isNaN(latitude) && !isNaN(longitude)) {
            return [latitude, longitude];
        }
    } catch {
        // ignore, handled below
    }
    adapter.log.debug('No location set in the system settings, querying the API at night, too');
    return [undefined, undefined];
}

/**
 * Reads the credit balance of the developer account (the call costs no credits),
 * updates the states info.credits.* and decides which calls to make.
 *
 * @param {InstanceType<typeof SolarEdgeAuth>} auth provides the auth header
 * @returns {Promise<import('./lib/credits').CreditMode>} calls to make; 'normal' if the balance is not available
 */
async function checkCredits(auth) {
    let response;
    try {
        response = await apiGet(auth, `${API_URL}/accounts/credits`);
    } catch (error) {
        if (error instanceof AuthError) {
            throw error;
        }
        // e.g. 404 for accounts without a credit balance; the data is read anyway
        adapter.log.debug(`No credit balance: ${describeError(error)}`);
        return 'normal';
    }
    const credits = parseCredits(response.data);
    if (!credits) {
        return 'normal';
    }
    const cycleEnd = formatDate(new Date(credits.cycleEnd));
    await adapter.setStateChangedAsync('info.credits.left', credits.left, true);
    await adapter.setStateChangedAsync('info.credits.allocated', credits.allocated, true);
    await adapter.setStateChangedAsync('info.credits.consumed', credits.consumed, true);
    await adapter.setStateChangedAsync('info.credits.tier', credits.tier, true);
    await adapter.setStateChangedAsync('info.credits.cycleEnd', cycleEnd, true);
    await adapter.setStateChangedAsync('info.credits.projectedDepletion', credits.projectedDepletion, true);

    const mode = creditMode(credits);
    const previous = await adapter.getStateAsync('info.credits.mode');
    if (((previous && previous.val) || 'normal') !== mode) {
        // logged on changes only, the adapter runs on a schedule
        if (mode === 'paused') {
            adapter.log.warn(
                `SolarEdge API credits used up (${credits.left} left), no API calls until the credits renew on ${cycleEnd}`,
            );
        } else if (mode === 'noPowerFlow') {
            adapter.log.warn(
                `SolarEdge API credits will run out on ${credits.projectedDepletion}, before they renew on ${cycleEnd}. ` +
                    'Power flow is not read until there are enough credits again; consider a longer schedule.',
            );
        } else {
            adapter.log.info('SolarEdge API credits are sufficient again, all data is read');
        }
        await adapter.setStateAsync('info.credits.mode', mode, true);
    }
    return mode;
}

/**
 * Fetches month, year and lifetime energy until midnight.
 *
 * @param {InstanceType<typeof SolarEdgeAuth>} auth provides the auth header
 * @param {string} baseUrl API URL of the site
 * @param {Date} now current time
 * @param {number} todayEnergy today's energy in Wh, subtracted from the lifetime counter
 * @returns {Promise<BaseValues>} energy until midnight in Wh
 */
async function fetchBase(auth, baseUrl, now, todayEnergy) {
    const midnight = startOfDay(now);
    const startOfYear = new Date(now.getFullYear(), 0, 1);
    // on January 1st there is nothing to fetch yet
    const monthResp =
        midnight > startOfYear
            ? await apiGet(
                  auth,
                  `${baseUrl}/energy?${query({ resolution: 'MONTH', unit: 'WH', from: startOfYear, to: midnight })}`,
              )
            : null;
    const { month, year } = monthAndYear(monthResp && monthResp.data, now);

    /** @type {number | null} */
    let lifetime = null;
    if (adapter.config.retrieveLastYearData) {
        const lifetimeResp = await apiGet(auth, `${baseUrl}/lifetime-energy`);
        if (lifetimeResp.data && typeof lifetimeResp.data.energy === 'number') {
            lifetime = convertToWh(lifetimeResp.data.energy, lifetimeResp.data.unit) - todayEnergy;
        }
    }
    return { date: dayKey(now), month, year, lifetime };
}

async function main() {
    const apikey = adapter.config.authType === 'apikey' ? adapter.config.apikey : '';
    const { clientId, clientSecret } = adapter.config;
    // SolarEdge appends the site id to the redirect URL, so it can be taken from there
    siteid = adapter.config.siteid || (apikey ? '' : extractSiteId(adapter.config.authCode));

    adapter.log.debug(`site id: ${siteid}`);
    adapter.log.debug(`auth type: ${apikey ? 'api key' : 'oauth2'}`);

    // adapter only works with siteid and credentials set
    if (!siteid || (!apikey && (!clientId || !clientSecret))) {
        if (adapter.config.authType === 'apikey') {
            adapter.log.error('siteid or api key not set');
        } else if (!clientId || !clientSecret) {
            adapter.log.error('client id or client secret not set');
        } else {
            adapter.log.error(
                'siteid not set: paste the complete redirect URL (including site_id) or enter the site id manually',
            );
        }
        adapter.stop?.();
    } else {
        const baseUrl = `${API_URL}/sites/${siteid}`;
        const auth = new SolarEdgeAuth({
            adapter,
            http: axios,
            apiKey: apikey,
            clientId,
            clientSecret,
            redirectUri: adapter.config.redirectUri,
            authCode: adapter.config.authCode,
        });

        // create state objects only on first run; they persist across scheduled restarts
        if (!(await adapter.getObjectAsync(`${siteid}.currentPower`))) {
            adapter.log.debug('creating states');
            await adapter.setObjectNotExistsAsync(siteid, {
                type: 'channel',
                common: { name: `Site ${siteid}` },
                native: {},
            });
            await createState('lastUpdateTime', {
                name: 'lastUpdateTime',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
                desc: 'Last update from inverter',
            });
            await createState('currentPower', {
                name: 'currentPower',
                type: 'number',
                read: true,
                write: false,
                role: 'value.power',
                desc: 'current power in W',
                unit: 'W',
            });
        }
        if (adapter.config.retrieveLastYearData && !(await adapter.getObjectAsync(`${siteid}.lifeTimeData`))) {
            await createState('lifeTimeData', {
                name: 'lifeTimeData',
                type: 'number',
                read: true,
                write: false,
                role: 'value.energy.produced',
                unit: 'Wh',
                desc: 'Lifetime energy in Wh',
            });
            await createState('lastYearData', {
                name: 'lastYearData',
                type: 'number',
                read: true,
                write: false,
                unit: 'Wh',
                role: 'value.energy.produced',
                desc: 'last year energy in Wh',
            });
        }
        if (adapter.config.retrieveLastMonthData && !(await adapter.getObjectAsync(`${siteid}.lastMonthData`))) {
            await createState('lastMonthData', {
                name: 'lastMonthData',
                type: 'number',
                read: true,
                write: false,
                role: 'value.energy.produced',
                unit: 'Wh',
                desc: 'last month energy in Wh',
            });
        }
        if (adapter.config.retrieveLastDayData && !(await adapter.getObjectAsync(`${siteid}.lastDayData`))) {
            await createState('lastDayData', {
                name: 'lastDayData',
                type: 'number',
                read: true,
                write: false,
                unit: 'Wh',
                role: 'value.energy.produced',
                desc: 'last day energy in Wh',
            });
        }
        if (adapter.config.currentPowerFlow && !(await adapter.getObjectAsync(`${siteid}.currentFlowStorageLevel`))) {
            const flowStates = {
                currentFlowGrid: ['Current flow: Grid', 'value.power', 'Current import from or export to the grid'],
                currentFlowLoad: ['Current flow: Load', 'value.power.consumed', 'Current total usage'],
                currentFlowPv: ['Current flow: PV', 'value.power.produced', 'Current production from PV'],
                currentFlowStorage: [
                    'Current flow: Storage',
                    'value.power',
                    'Current charge or discharge power of the battery',
                ],
            };
            for (const [id, [name, role, desc]] of Object.entries(flowStates)) {
                await createState(id, { name, type: 'number', read: true, write: false, unit: 'kW', role, desc });
            }
            await createState('currentFlowGridStatus', {
                name: 'Current flow: Grid status',
                type: 'string',
                read: true,
                write: false,
                role: 'text',
                states: { IMPORT: 'IMPORT', EXPORT: 'EXPORT', IDLE: 'IDLE', GRID_OUTAGE: 'GRID_OUTAGE' },
                desc: 'IMPORT, EXPORT, IDLE or GRID_OUTAGE',
            });
            await createState('currentFlowStorageStatus', {
                name: 'Current flow: Storage status',
                type: 'string',
                read: true,
                write: false,
                role: 'text',
                states: { CHARGE: 'CHARGE', DISCHARGE: 'DISCHARGE', IDLE: 'IDLE' },
                desc: 'CHARGE, DISCHARGE or IDLE',
            });
            await createState('currentFlowStorageLevel', {
                name: 'Current flow: Storage charge level',
                type: 'number',
                read: true,
                write: false,
                unit: '%',
                role: 'value.battery',
                desc: 'Current battery charge level',
            });
        }

        let authFailed = false;
        const now = new Date();
        const today = dayKey(now);
        // instances from before the option existed have no value: pause by default
        const daylight = adapter.config.pauseAtNight === false || isDaylight(now, ...(await getLocation()));

        let credits = 'normal';
        if (daylight) {
            try {
                credits = await checkCredits(auth);
            } catch (error) {
                if (error instanceof AuthError) {
                    authFailed = true;
                    adapter.log.error(error.message);
                } else {
                    adapter.log.error(`Cannot check the API credits: ${describeError(error)}`);
                }
            }
        }

        if (!daylight) {
            // no production at night: save the credits
            adapter.log.debug('Night, no API calls');
            await adapter.setStateChangedAsync(`${siteid}.currentPower`, 0, true);
            const cache = /** @type {QuarterCache|null} */ (await readJsonState(CACHE_STATE));
            if (adapter.config.retrieveLastDayData && (!cache || cache.date !== today)) {
                await adapter.setStateChangedAsync(`${siteid}.lastDayData`, 0, true);
            }
        } else if (authFailed) {
            // already logged
        } else if (credits === 'paused') {
            adapter.log.debug('No API credits left, no API calls');
        } else {
            try {
                // one call per run: today's quarter hour energy, gives today's energy and the current power
                const energyResp = await apiGet(
                    auth,
                    `${baseUrl}/energy?${query({ resolution: 'QUARTER_HOUR', unit: 'WH', from: quarterWindowStart(now), to: now })}`,
                );
                const cache = mergeQuarters(
                    /** @type {QuarterCache|null} */ (await readJsonState(CACHE_STATE)),
                    energyResp.data,
                    now,
                );
                await writeJsonState(CACHE_STATE, cache);
                const todayEnergy = sumQuarters(cache);
                const power = currentPower(cache, now);

                adapter.log.debug(`Current power for ${siteid}: ${power.power} W, today: ${todayEnergy} Wh`);
                adapter.log.debug('updating states');

                if (power.timestamp !== null) {
                    await adapter.setStateChangedAsync(
                        `${siteid}.lastUpdateTime`,
                        formatDate(new Date(power.timestamp)),
                        true,
                    );
                }
                await adapter.setStateChangedAsync(`${siteid}.currentPower`, power.power, true);
                if (adapter.config.retrieveLastDayData) {
                    await adapter.setStateChangedAsync(`${siteid}.lastDayData`, todayEnergy, true);
                }

                // month, year and lifetime until midnight are fetched once per day; today's energy is added
                if (adapter.config.retrieveLastMonthData || adapter.config.retrieveLastYearData) {
                    let base = /** @type {BaseValues|null} */ (await readJsonState(BASE_STATE));
                    if (!base || base.date !== today) {
                        base = await fetchBase(auth, baseUrl, now, todayEnergy);
                        await writeJsonState(BASE_STATE, base);
                    }
                    if (adapter.config.retrieveLastMonthData) {
                        await adapter.setStateChangedAsync(`${siteid}.lastMonthData`, base.month + todayEnergy, true);
                    }
                    if (adapter.config.retrieveLastYearData) {
                        await adapter.setStateChangedAsync(`${siteid}.lastYearData`, base.year + todayEnergy, true);
                        if (typeof base.lifetime === 'number') {
                            await adapter.setStateChangedAsync(
                                `${siteid}.lifeTimeData`,
                                base.lifetime + todayEnergy,
                                true,
                            );
                        }
                    }
                }
            } catch (error) {
                if (error instanceof AuthError) {
                    authFailed = true;
                    adapter.log.error(error.message);
                } else {
                    adapter.log.error(`Cannot read data from solaredge cloud: ${describeError(error)}`);
                }
            }
        }

        if (adapter.config.currentPowerFlow && daylight && !authFailed && credits === 'normal') {
            try {
                const powerFlowResp = await apiGet(auth, `${baseUrl}/power-flow`);
                const flow = parsePowerFlow(powerFlowResp.data);
                if (flow) {
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowGrid`, flow.grid, true);
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowLoad`, flow.load, true);
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowPv`, flow.pv, true);
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowStorage`, flow.storage, true);
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowGridStatus`, flow.gridStatus, true);
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowStorageStatus`, flow.storageStatus, true);
                    await adapter.setStateChangedAsync(`${siteid}.currentFlowStorageLevel`, flow.storageLevel, true);
                }
            } catch (error) {
                if (error.response && error.response.status === 403) {
                    adapter.log.warn(
                        'Power flow data requires Business Pro or Enterprise tier. See https://developer.solaredge.com/',
                    );
                } else {
                    adapter.log.error(`Cannot read power flow from solaredge cloud: ${describeError(error)}`);
                }
            }
        }

        adapter.log.debug('Done, stopping...');

        // Change the schedule to a random seconds to spread the calls over the minute
        // and remember a site id taken from the redirect URL
        try {
            const instObj = await adapter.getForeignObjectAsync(`system.adapter.${adapter.namespace}`);
            let changed = false;
            // the old default (every 15 minutes) needs more credits than the free tier has; changed once only
            if (instObj && !instObj.native.scheduleMigrated) {
                if (/^(\d+ )?\*\/15 \* \* \* \*$/.test(instObj.common.schedule || '')) {
                    instObj.common.schedule = '*/30 * * * *';
                    adapter.log.info(
                        'Schedule changed from every 15 to every 30 minutes to stay within the free API credits',
                    );
                }
                instObj.native.scheduleMigrated = true;
                changed = true;
            }
            if (instObj && instObj.common && instObj.common.schedule === '*/30 * * * *') {
                instObj.common.schedule = `${Math.floor(Math.random() * 60)} */30 * * * *`;
                adapter.log.info(`Default schedule found and adjusted to spread calls better over the minute`);
                changed = true;
            }
            if (instObj && !instObj.native.siteid) {
                instObj.native.siteid = siteid;
                adapter.log.info(`Site id ${siteid} taken from the redirect URL`);
                changed = true;
            }
            if (instObj && changed) {
                await adapter.setForeignObjectAsync(`system.adapter.${adapter.namespace}`, instObj);
            }
        } catch (err) {
            adapter.log.error(`Could not check or adjust the instance settings: ${err.message}`);
        }

        adapter.stop?.();
    }
}

if (require.main !== module) {
    // Export startAdapter in compact mode
    module.exports = startAdapter;
} else {
    // otherwise start the instance directly
    startAdapter();
}
