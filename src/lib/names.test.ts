import assert from 'node:assert/strict';
import ioPackage from '../../io-package.json';
import { CHANNELS, DATAPOINTS } from './datapoints';
import {
    AUDIO_SIGNAL_OBJECT,
    DEVICE_INFO_STATES,
    displayObjects,
    FIRMWARE_STATES,
    SIGNAL_INFO_STATES,
    VIDEO_RESOLUTION_STATES,
} from './info';
import { tr } from './names';
import { usCommands, usCommandsZone } from './states';

const LANGUAGES = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'ru', 'uk', 'zh-cn'];

describe('names', () => {
    it('has a translation in all languages for every object name', () => {
        const objects = [
            AUDIO_SIGNAL_OBJECT,
            ...Object.values(DEVICE_INFO_STATES),
            ...Object.values(displayObjects()),
            ...[SIGNAL_INFO_STATES, VIDEO_RESOLUTION_STATES, FIRMWARE_STATES].flatMap(list =>
                Object.values(list).map(entry => entry.obj),
            ),
            ...usCommands,
            ...usCommandsZone,
        ];
        const names = new Set([
            ...Object.values(CHANNELS),
            ...DATAPOINTS.map(dp => dp.common.name),
            ...objects.map(obj => obj.common.name as string),
            // channels of the multi zone amplifiers
            ...[2, 4, 6, 8, 10, 12].map(zone => `Zone ${zone}`),
        ]);
        assert.ok(names.size > 200, `found only ${names.size} names`);
        for (const name of names) {
            const translated = tr(name) as Record<string, string>;
            assert.equal(typeof translated, 'object', `missing translation: ${name}`);
            assert.deepEqual(Object.keys(translated).sort(), LANGUAGES, name);
            assert.equal(translated.en, name);
            for (const [lang, text] of Object.entries(translated)) {
                assert.ok(text && !text.includes('%'), `${name}: ${lang}`);
            }
        }
    });

    it('puts the number into every language', () => {
        const name = tr('Zone 10') as ioBroker.Translated;
        assert.equal(name.de, 'Zone 10');
        assert.equal((tr('Zone 3 volume') as ioBroker.Translated).de, 'Zone 3: Lautstärke');
        assert.equal((tr('Subwoofer 2 level') as ioBroker.Translated).de, 'Subwoofer 2 Pegel');
        assert.equal(tr('Unknown name 5'), 'Unknown name 5');
    });

    it('uses the same texts for the objects in io-package.json', () => {
        for (const obj of ioPackage.instanceObjects) {
            assert.deepEqual(obj.common.name, tr(obj.common.name.en), obj._id);
        }
    });
});
