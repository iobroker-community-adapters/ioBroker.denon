import assert from 'node:assert/strict';
import { CHECK_INPUT_AFTER_MS, InputPowerOn, MAX_CHECKS } from './inputpoweron';

describe('InputPowerOn', () => {
    let reported: Map<string, ioBroker.StateValue>;
    let sent: string[];
    let timers: Map<number, () => void>;
    let feature: InputPowerOn;

    // Runs all timers which are pending now
    function nextCheck(): void {
        const callbacks = [...timers.values()];
        timers.clear();
        callbacks.forEach(cb => cb());
    }

    beforeEach(() => {
        reported = new Map<string, ioBroker.StateValue>([
            ['system.power', false],
            ['main.power', false],
            ['main.input', 'TV'],
            ['zone2.power', false],
            ['zone2.input', 'CD'],
        ]);
        sent = [];
        timers = new Map();
        let nextTimer = 1;
        feature = new InputPowerOn({
            lastReported: id => reported.get(id),
            send: commands => {
                sent.push(...commands);
                return Promise.resolve();
            },
            setTimeout: (cb, ms) => {
                assert.equal(ms, CHECK_INPUT_AFTER_MS);
                timers.set(nextTimer, cb);
                return nextTimer++;
            },
            clearTimeout: handle => timers.delete(handle as number),
        });
    });

    // The receiver reports that it was switched on
    function reportOn(): void {
        reported.set('system.power', true);
        reported.set('main.power', true);
    }

    it('switches on the zone in front of the input', () => {
        assert.deepEqual(feature.prepare('main.input', ['SIBD']), ['ZMON', 'SIBD']);
        assert.deepEqual(feature.prepare('zone2.input', ['Z2BD']), ['Z2ON', 'Z2BD']);
    });

    it('switches on a zone which is off while the receiver is on', () => {
        reportOn();
        assert.deepEqual(feature.prepare('main.input', ['SIBD']), ['SIBD']);
        assert.deepEqual(feature.prepare('zone2.input', ['Z2BD']), ['Z2ON', 'Z2BD']);
    });

    it('changes no other commands and nothing if the power state is unknown', () => {
        assert.deepEqual(feature.prepare('main.volume', ['MV40']), ['MV40']);
        assert.deepEqual(feature.prepare('main.audio.inputMode', ['SDHDMI']), ['SDHDMI']);
        reported.clear();
        assert.deepEqual(feature.prepare('main.input', ['SIBD']), ['SIBD']);
        assert.equal(timers.size, 0);
    });

    it('sends the input again if the receiver started with the previous one', () => {
        feature.prepare('main.input', ['SIBD']);
        reportOn();
        nextCheck();
        assert.deepEqual(sent, ['SIBD']);
        reported.set('main.input', 'BD');
        nextCheck();
        assert.deepEqual(sent, ['SIBD']);
        assert.equal(timers.size, 0);
    });

    it('gives up after the last check', () => {
        feature.prepare('main.input', ['SIBD']);
        reportOn();
        for (let i = 0; i < MAX_CHECKS + 2; i++) {
            nextCheck();
        }
        assert.equal(sent.length, MAX_CHECKS);
        assert.equal(timers.size, 0);
    });

    it('sends nothing again if the input was taken over or another one was selected at the receiver', () => {
        feature.prepare('main.input', ['SIBD']);
        reportOn();
        reported.set('main.input', 'GAME');
        nextCheck();
        assert.deepEqual(sent, []);
        assert.equal(timers.size, 0);
    });

    it('sends nothing to a receiver which was switched off again', () => {
        feature.prepare('main.input', ['SINET']);
        nextCheck();
        assert.deepEqual(sent, []);
    });

    it('needs no check if the receiver already starts with this input', () => {
        assert.deepEqual(feature.prepare('main.input', ['SITV']), ['ZMON', 'SITV']);
        assert.equal(timers.size, 0);
    });

    it('checks only the last selected input and nothing after stop()', () => {
        feature.prepare('main.input', ['SIBD']);
        feature.prepare('main.input', ['SIGAME']);
        reportOn();
        nextCheck();
        assert.deepEqual(sent, ['SIGAME']);
        feature.stop();
        assert.equal(timers.size, 0);
    });
});
