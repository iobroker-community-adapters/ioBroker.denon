/**
 * Objects of DENON POA-3012CI multi zone amplifiers (receiver type "US"). AV receivers use the table in datapoints.ts.
 */

/** Objects of every amplifier zone (zone2, zone4 ... zone12) */
export const usCommandsZone: ioBroker.StateObject[] = [
    {
        _id: 'speakerOneVolume',
        type: 'state',
        common: {
            name: 'Speaker One Volume',
            role: 'level.volume',
            type: 'number',
            write: true,
            read: true,
            min: 0,
            max: 99,
        },
        native: {},
    },
    {
        _id: 'speakerTwoVolume',
        type: 'state',
        common: {
            name: 'Speaker Two Volume',
            role: 'level.volume',
            type: 'number',
            write: true,
            read: true,
            min: 0,
            max: 99,
        },
        native: {},
    },
    {
        _id: 'selectInputOne',
        type: 'state',
        common: {
            name: 'Speaker One Select Input',
            role: 'media.input',
            type: 'string',
            write: true,
            read: true,
            states: {
                0: 'BUS L',
                1: 'BUS R',
                2: 'BUS M',
                3: 'AUX',
            },
        },
        native: {},
    },
    {
        _id: 'selectInputTwo',
        type: 'state',
        common: {
            name: 'Speaker Two Select Input',
            role: 'media.input',
            type: 'string',
            write: true,
            read: true,
            states: {
                0: 'BUS L',
                1: 'BUS R',
                2: 'BUS M',
                3: 'AUX',
            },
        },
        native: {},
    },
    {
        _id: 'operationMode',
        type: 'state',
        common: {
            name: 'Operation Mode',
            role: 'state',
            type: 'string',
            write: true,
            read: true,
            states: {
                0: 'NORMAL',
                1: 'BRIDGED',
            },
        },
        native: {},
    },
    {
        _id: 'lowCutFilterSpeakerOne',
        type: 'state',
        common: {
            name: 'Speaker One Channel Low Cut Filter',
            role: 'switch',
            type: 'boolean',
            write: true,
            read: true,
        },
        native: {},
    },
    {
        _id: 'lowCutFilterSpeakerTwo',
        type: 'state',
        common: {
            name: 'Speaker Two Channel Low Cut Filter',
            role: 'switch',
            type: 'boolean',
            write: true,
            read: true,
        },
        native: {},
    },
    {
        _id: 'zoneTurnOnModeChange',
        type: 'state',
        common: {
            name: 'Zone Turn On Mode Change',
            role: 'state',
            type: 'string',
            write: true,
            read: true,
            states: {
                0: 'Constant',
                1: 'Trigger in',
                2: 'Audio signal',
                3: 'Off',
            },
        },
        native: {},
    },
    {
        _id: 'triggerInput',
        type: 'state',
        common: {
            name: 'Zone Trigger Input',
            role: 'switch',
            type: 'boolean',
            write: true,
            read: true,
        },
        native: {},
    },
    {
        _id: 'audioSignalInput',
        type: 'state',
        common: {
            name: 'Channel Audio Signal Input',
            role: 'switch',
            type: 'boolean',
            write: true,
            read: true,
        },
        native: {},
    },
];

export const usCommands: ioBroker.StateObject[] = [
    {
        _id: 'system.powerConfigurationChange',
        type: 'state',
        common: {
            name: 'Power Configuration Change',
            role: 'state',
            type: 'string',
            write: true,
            read: true,
            states: {
                0: 'Power Button',
                1: 'Master Trigger',
                2: 'On Line',
            },
        },
        native: {},
    },
    {
        _id: 'system.masterTriggerInput',
        type: 'state',
        common: {
            name: 'Master Trigger Input',
            role: 'switch',
            type: 'boolean',
            write: true,
            read: true,
        },
        native: {},
    },
];

/** Protocol codes of the value lists above, in the order of their keys 0, 1, 2 ... */
const US_CODES: Readonly<Record<string, readonly string[]>> = {
    selectInputOne: ['BUSL', 'BUSR', 'BUSM', 'AUX'],
    selectInputTwo: ['BUSL', 'BUSR', 'BUSM', 'AUX'],
    operationMode: ['NOR', 'BRI'],
    zoneTurnOnModeChange: ['CONT', 'TRIG', 'ASIG', 'OFF'],
    'system.powerConfigurationChange': ['PBTN', 'TRIG', 'ONLI'],
};

/**
 * Resolves the value written into a state with a value list. Selection lists write the key, scripts often the label.
 *
 * @param id id as in the lists above, i.e. without the zone
 * @param val key (as number or string), label or protocol code
 * @returns protocol code or undefined if the value is not in the list
 */
export function usCode(id: string, val: ioBroker.StateValue): string | undefined {
    const normalize = (text: unknown): string => String(text).replace(/\s/g, '').toUpperCase();
    const obj = [...usCommandsZone, ...usCommands].find(o => o._id === id);
    const labels = (obj?.common.states ?? {}) as Record<string, string>;
    const text = normalize(val);
    return US_CODES[id]?.find((code, key) => text === String(key) || text === code || text === normalize(labels[key]));
}

/** Ids of all states of a POA multi zone amplifier which can be written */
export const US_STATE_IDS: ReadonlySet<string> = new Set([
    ...usCommands.map(obj => obj._id),
    ...[2, 4, 6, 8, 10, 12].flatMap(zone => usCommandsZone.map(obj => `zone${zone}.${obj._id}`)),
]);
