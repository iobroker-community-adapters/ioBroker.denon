import assert from 'node:assert/strict';
import { US_STATE_IDS, usCode } from './states';

describe('states of multi zone amplifiers', () => {
    it('accepts key, label and protocol code of the value lists', () => {
        for (const val of ['0', 0, 'NORMAL', 'normal', 'NOR']) {
            assert.equal(usCode('operationMode', val), 'NOR', String(val));
        }
        for (const val of ['1', 1, 'BRIDGED', 'Bridged', 'BRI']) {
            assert.equal(usCode('operationMode', val), 'BRI', String(val));
        }
        for (const id of ['selectInputOne', 'selectInputTwo']) {
            assert.equal(usCode(id, '0'), 'BUSL');
            assert.equal(usCode(id, 1), 'BUSR');
            assert.equal(usCode(id, 'BUS M'), 'BUSM');
            assert.equal(usCode(id, 'BUSL'), 'BUSL');
            assert.equal(usCode(id, 'AUX'), 'AUX');
        }
        assert.equal(usCode('zoneTurnOnModeChange', 2), 'ASIG');
        assert.equal(usCode('zoneTurnOnModeChange', 'Trigger in'), 'TRIG');
        assert.equal(usCode('zoneTurnOnModeChange', 'OFF'), 'OFF');
        assert.equal(usCode('system.powerConfigurationChange', '2'), 'ONLI');
        assert.equal(usCode('system.powerConfigurationChange', 'power button'), 'PBTN');
    });

    it('rejects everything else instead of falling back to a value', () => {
        for (const val of ['', '2', 2, 'xyz', false, null]) {
            assert.equal(usCode('operationMode', val), undefined, String(val));
        }
        assert.equal(usCode('selectInputOne', 4), undefined);
        assert.equal(usCode('zoneTurnOnModeChange', true), undefined);
        assert.equal(usCode('triggerInput', '0'), undefined);
    });

    it('knows the ids of all zones', () => {
        assert.equal(US_STATE_IDS.has('zone12.operationMode'), true);
        assert.equal(US_STATE_IDS.has('system.masterTriggerInput'), true);
        assert.equal(US_STATE_IDS.has('zone3.operationMode'), false);
    });
});
