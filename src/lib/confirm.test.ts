import assert from 'node:assert/strict';
import {
    ANSWER_WITHIN_MS,
    CommandConfirmation,
    type CommandState,
    CONFIRM_AFTER_MS,
    CONFIRM_AFTER_POWER_ON_MS,
} from './confirm';

/** Adapter and receiver in memory with a clock which is moved by the test */
class FakeHost {
    public readonly states = new Map<string, CommandState>();
    public readonly queries: string[] = [];
    public readonly writes: [string, ioBroker.StateValue][] = [];
    public readonly notConfirmed: string[] = [];
    public connected = true;
    /** Lines the receiver answers a query with */
    public answer: ((query: string) => void) | undefined;
    public now = 1_000_000;
    public readonly confirmation: CommandConfirmation;
    private readonly timers = new Map<number, { cb: () => void; at: number }>();
    private nextTimer = 1;
    private chain: Promise<void> = Promise.resolve();

    public constructor() {
        this.confirmation = new CommandConfirmation({
            getState: id => Promise.resolve(this.states.get(id)),
            setConfirmed: (id, val) => {
                this.writes.push([id, val]);
                this.report(id, val);
                return Promise.resolve();
            },
            sendQueries: queries => {
                this.queries.push(...queries);
                queries.forEach(query => this.answer?.(query));
                return Promise.resolve();
            },
            enqueue: fn => (this.chain = this.chain.then(fn)),
            isConnected: () => this.connected,
            onNotConfirmed: id => this.notConfirmed.push(id),
            setTimeout: (cb, ms) => {
                this.timers.set(this.nextTimer, { cb, at: this.now + ms });
                return this.nextTimer++;
            },
            clearTimeout: handle => this.timers.delete(handle as number),
        });
    }

    public get timerCount(): number {
        return this.timers.size;
    }

    // Value reported by the receiver
    public report(id: string, val: ioBroker.StateValue): void {
        this.states.set(id, { val, ack: true });
        this.confirmation.remember(id, val);
    }

    // A line which waits behind the ones received before
    public reportInLine(id: string, val: ioBroker.StateValue): void {
        this.chain = this.chain.then(() => this.report(id, val));
    }

    // Value written by the user
    public write(id: string, val: ioBroker.StateValue): void {
        this.states.set(id, { val, ack: false });
        this.confirmation.cancel(id);
    }

    // Value written by the user and sent
    public command(id: string, val: ioBroker.StateValue, query: string, powerOn = false): void {
        this.write(id, val);
        this.confirmation.watch(id, val, [query], powerOn);
    }

    public async advance(ms: number): Promise<void> {
        const end = this.now + ms;
        for (;;) {
            const next = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) {
                break;
            }
            this.timers.delete(next[0]);
            this.now = next[1].at;
            next[1].cb();
            await new Promise(resolve => setImmediate(resolve));
        }
        this.now = end;
        await new Promise(resolve => setImmediate(resolve));
    }
}

describe('CommandConfirmation', () => {
    const realNow = Date.now;
    let host: FakeHost;

    beforeEach(() => {
        host = new FakeHost();
        Date.now = () => host.now;
        host.report('main.volume', 40);
    });

    afterEach(() => {
        Date.now = realNow;
    });

    it('does nothing if the receiver reports the value', async () => {
        host.command('main.volume', 45, 'MV?');
        await host.advance(500);
        host.report('main.volume', 45);
        assert.equal(host.timerCount, 0);
        await host.advance(60_000);
        assert.deepEqual(host.queries, []);
        assert.deepEqual(host.writes, []);
    });

    it('does nothing if the state was confirmed without a report of this instance', async () => {
        host.command('main.volume', 45, 'MV?');
        host.states.set('main.volume', { val: 45, ack: true });
        await host.advance(60_000);
        assert.deepEqual(host.queries, []);
        assert.deepEqual(host.writes, []);
    });

    it('reads the value back if the receiver stays silent and lets the answer win', async () => {
        host.answer = () => host.report('main.volume', 42);
        host.command('main.volume', 45, 'MV?');
        await host.advance(CONFIRM_AFTER_MS - 1);
        assert.deepEqual(host.queries, []);
        await host.advance(60_000);
        assert.deepEqual(host.queries, ['MV?']);
        assert.deepEqual(host.writes, []);
        assert.deepEqual(host.states.get('main.volume'), { val: 42, ack: true });
        assert.deepEqual(host.notConfirmed, []);
    });

    it('shows the last reported value if the query stays unanswered too', async () => {
        host.command('main.volume', 45, 'MV?');
        await host.advance(CONFIRM_AFTER_MS + ANSWER_WITHIN_MS);
        assert.deepEqual(host.writes, [['main.volume', 40]]);
        assert.deepEqual(host.notConfirmed, ['main.volume']);
        assert.equal(host.timerCount, 0);
        // a late report still corrects the value
        host.report('main.volume', 45);
        await host.advance(60_000);
        assert.deepEqual(host.states.get('main.volume'), { val: 45, ack: true });
        assert.equal(host.writes.length, 1);
    });

    it('does not overwrite a value which is just being processed', async () => {
        host.command('main.volume', 45, 'MV?');
        await host.advance(CONFIRM_AFTER_MS + ANSWER_WITHIN_MS - 1);
        host.reportInLine('main.volume', 45);
        await host.advance(1);
        assert.deepEqual(host.writes, []);
        assert.deepEqual(host.states.get('main.volume'), { val: 45, ack: true });
    });

    it('waits longer while the receiver is switching on, also for other commands', async () => {
        host.report('zone2.power', false);
        host.command('main.volume', 45, 'MV?');
        await host.advance(1_000);
        host.command('zone2.power', true, 'Z2?', true);
        host.command('zone2.volume', 30, 'Z2?');
        await host.advance(CONFIRM_AFTER_POWER_ON_MS - 1);
        assert.deepEqual(host.queries, []);
        host.report('zone2.power', true);
        host.report('zone2.volume', 30);
        host.report('main.volume', 45);
        await host.advance(60_000);
        assert.deepEqual(host.queries, []);
        assert.deepEqual(host.writes, []);
    });

    it('starts again with every new command, also with the same value', async () => {
        host.command('main.volume', 45, 'MV?');
        await host.advance(CONFIRM_AFTER_MS - 1);
        host.command('main.volume', 46, 'MV?');
        await host.advance(CONFIRM_AFTER_MS - 1);
        assert.deepEqual(host.queries, []);
        await host.advance(1);
        assert.deepEqual(host.queries, ['MV?']);
        host.command('main.volume', 46, 'MV?');
        await host.advance(ANSWER_WITHIN_MS);
        assert.deepEqual(host.writes, []);
        assert.equal(host.timerCount, 1);
    });

    it('waits for the reconnect if the connection was lost after sending', async () => {
        host.command('system.power', false, 'PW?');
        host.connected = false;
        await host.advance(60_000);
        assert.deepEqual(host.writes, []);
        assert.equal(host.timerCount, 0);
        host.connected = true;
        host.answer = () => host.report('system.power', false);
        host.confirmation.resume();
        await host.advance(CONFIRM_AFTER_MS);
        assert.deepEqual(host.queries, ['PW?']);
        assert.deepEqual(host.states.get('system.power'), { val: false, ack: true });
    });

    it('restores a rejected value at once, but not a newer one', async () => {
        host.write('main.volume', 'abc');
        assert.equal(await host.confirmation.restore('main.volume', 'abc'), true);
        assert.deepEqual(host.states.get('main.volume'), { val: 40, ack: true });

        host.write('main.volume', 'abc');
        host.write('main.volume', 41);
        assert.equal(await host.confirmation.restore('main.volume', 'abc'), false);
        assert.deepEqual(host.states.get('main.volume'), { val: 41, ack: false });
    });

    it('confirms with null if the receiver never reported a value', async () => {
        host.write('netAudio.loadPreset', 'abc');
        await host.confirmation.restore('netAudio.loadPreset', 'abc');
        assert.deepEqual(host.states.get('netAudio.loadPreset'), { val: null, ack: true });
    });

    it('stops all checks on unload', async () => {
        host.command('main.volume', 45, 'MV?');
        host.confirmation.stop();
        assert.equal(host.timerCount, 0);
        host.command('main.volume', 46, 'MV?');
        assert.equal(host.timerCount, 0);
        assert.equal(await host.confirmation.restore('main.volume', 46), false);
        assert.deepEqual(host.writes, []);
    });
});
