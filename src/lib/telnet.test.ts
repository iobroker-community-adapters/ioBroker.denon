import assert from 'node:assert/strict';
import net from 'node:net';
import { DenonTelnetClient, isPowerOnCommand, LineBuffer, type TimerProvider } from './telnet';

const timers: TimerProvider = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: h => clearTimeout(h as NodeJS.Timeout),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: h => clearInterval(h as NodeJS.Timeout),
};
const silentLog = { debug: () => {}, info: () => {}, warn: () => {} };

/** Fake AVR: records received commands with timestamps and can push lines */
class FakeAvr {
    public readonly server: net.Server;
    public readonly received: { cmd: string; at: number }[] = [];
    public sockets: net.Socket[] = [];
    public connections = 0;
    /** Local ports the clients connected from */
    public readonly ports: (number | undefined)[] = [];

    public constructor() {
        this.server = net.createServer(socket => {
            this.connections++;
            this.sockets.push(socket);
            this.ports.push(socket.remotePort);
            let buf = '';
            socket.on('data', d => {
                buf += d.toString('latin1');
                let idx: number;
                while ((idx = buf.indexOf('\r')) !== -1) {
                    this.received.push({ cmd: buf.substring(0, idx), at: Date.now() });
                    buf = buf.substring(idx + 1);
                }
            });
            socket.on('error', () => {});
        });
    }

    public listen(): Promise<number> {
        return new Promise(resolve => {
            this.server.listen(0, '127.0.0.1', () => resolve((this.server.address() as net.AddressInfo).port));
        });
    }

    public dropClients(): void {
        for (const s of this.sockets) {
            s.destroy();
        }
        this.sockets = [];
    }

    public close(): Promise<void> {
        this.dropClients();
        return new Promise(resolve => this.server.close(() => resolve()));
    }
}

function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const check = (): void => {
            if (cond()) {
                return resolve();
            }
            if (Date.now() - start > timeoutMs) {
                return reject(new Error('timeout'));
            }
            setTimeout(check, 5);
        };
        check();
    });
}

describe('telnet', () => {
    describe('LineBuffer', () => {
        it('joins lines split across TCP chunks', () => {
            const lb = new LineBuffer();
            assert.deepEqual(lb.push(Buffer.from('MV4')), []);
            assert.deepEqual(lb.push(Buffer.from('55\rMU')), ['MV455']);
            assert.deepEqual(lb.push(Buffer.from('OFF\r')), ['MUOFF']);
        });

        it('does NOT split at LF, which is a valid NSE attribute byte', () => {
            const lb = new LineBuffer();
            const lines = lb.push(Buffer.from('NSE1\nFavorites   \rNSE2\u0002Internet Radio\r', 'latin1'));
            assert.deepEqual(lines, ['NSE1\nFavorites   ', 'NSE2\u0002Internet Radio']);
        });

        it('tolerates CRLF terminated devices', () => {
            const lb = new LineBuffer();
            assert.deepEqual(lb.push(Buffer.from('PWON\r\nMV50\r\n')), ['PWON', 'MV50']);
        });

        it('decodes UTF-8 split across chunks', () => {
            const lb = new LineBuffer();
            const bytes = Buffer.from('NSE1\u0001Künstler\r', 'utf8');
            const cut = bytes.indexOf(0xc3) + 1; // split inside the two byte sequence of "ü"
            assert.deepEqual(lb.push(bytes.subarray(0, cut)), []);
            assert.deepEqual(lb.push(bytes.subarray(cut)), ['NSE1\u0001Künstler']);
        });

        it('ignores empty lines', () => {
            assert.deepEqual(new LineBuffer().push(Buffer.from('\r\r\rSITV\r')), ['SITV']);
        });
    });

    describe('isPowerOnCommand', () => {
        it('detects system and zone power on', () => {
            assert.equal(isPowerOnCommand('PWON'), true);
            assert.equal(isPowerOnCommand('ZMON'), true);
            assert.equal(isPowerOnCommand('Z2ON'), true);
            assert.equal(isPowerOnCommand('PW?'), false);
            assert.equal(isPowerOnCommand('Z2ONLINE'), false);
        });
    });

    describe('DenonTelnetClient', function () {
        this.timeout(10_000);
        let avr: FakeAvr;
        let client: DenonTelnetClient | undefined;

        beforeEach(() => {
            avr = new FakeAvr();
        });

        afterEach(async () => {
            client?.stop();
            client = undefined;
            await avr.close();
        });

        async function connect(
            extra: Partial<ConstructorParameters<typeof DenonTelnetClient>[0]> = {},
        ): Promise<DenonTelnetClient> {
            const port = await avr.listen();
            const c = new DenonTelnetClient({
                host: '127.0.0.1',
                port,
                minCommandInterval: 50,
                powerOnDelay: 300,
                reconnectMinMs: 50,
                reconnectMaxMs: 200,
                timers,
                log: silentLog,
                ...extra,
            });
            client = c;
            const connected = new Promise<void>(resolve => c.once('connected', resolve));
            c.start();
            await connected;
            return c;
        }

        it('emits complete lines', async () => {
            const c = await connect();
            const lines: string[] = [];
            c.on('line', l => lines.push(l));
            await waitFor(() => avr.sockets.length === 1);
            avr.sockets[0].write('MV4');
            avr.sockets[0].write('55\rSITV\r');
            await waitFor(() => lines.length === 2);
            assert.deepEqual(lines, ['MV455', 'SITV']);
        });

        it('keeps at least the minimum interval between commands', async () => {
            const c = await connect({ minCommandInterval: 60 });
            await c.sendMany(['PW?', 'MV?', 'SI?', 'MS?']);
            await waitFor(() => avr.received.length === 4);
            for (let i = 1; i < avr.received.length; i++) {
                // small tolerance for timer granularity
                assert.ok(avr.received[i].at - avr.received[i - 1].at >= 55);
            }
        });

        it('clamps the interval to the protocol minimum of 50 ms', async () => {
            const c = await connect({ minCommandInterval: 1 });
            await c.sendMany(['PW?', 'MV?']);
            await waitFor(() => avr.received.length === 2);
            assert.ok(avr.received[1].at - avr.received[0].at >= 45);
        });

        it('pauses after power on', async () => {
            const c = await connect({ powerOnDelay: 300 });
            await c.sendMany(['PWON', 'MV?']);
            await waitFor(() => avr.received.length === 2);
            assert.ok(avr.received[1].at - avr.received[0].at >= 280);
        });

        it('sends high priority commands before queued normal ones', async () => {
            const c = await connect({ minCommandInterval: 80 });
            void c.sendMany(['NSE', 'SLP?', 'Z2SLP?', 'MSQUICK ?'], 'normal');
            void c.send('MVUP', 'high');
            await waitFor(() => avr.received.length === 5);
            const order = avr.received.map(r => r.cmd);
            // the first normal command may already be on the wire, the user command must come right after
            assert.ok(order.indexOf('MVUP') <= 1);
            assert.deepEqual(
                order.filter(o => o !== 'MVUP'),
                ['NSE', 'SLP?', 'Z2SLP?', 'MSQUICK ?'],
            );
        });

        it('reconnects after the AVR closed the connection', async () => {
            const c = await connect();
            const reconnected = new Promise<void>(resolve => c.once('connected', resolve));
            await waitFor(() => avr.sockets.length === 1);
            avr.dropClients();
            await reconnected;
            // The client can report "connected" before the server side has counted the socket
            // (seen on macOS runners with Node.js 26), so wait for the server instead of asserting at once
            await waitFor(() => avr.connections === 2);
            assert.equal(avr.connections, 2);
            assert.equal(c.connected, true);
        });

        it('reports a refused connection once and flags repetitions', async () => {
            const port = await avr.listen();
            await avr.close();
            const errors: { code: string; repeated: boolean }[] = [];
            const c = new DenonTelnetClient({
                host: '127.0.0.1',
                port,
                minCommandInterval: 50,
                reconnectMinMs: 20,
                reconnectMaxMs: 40,
                timers,
                log: silentLog,
            });
            client = c;
            c.on('connectError', (code, _msg, repeated) => errors.push({ code, repeated }));
            c.start();
            await waitFor(() => errors.length >= 3);
            assert.deepEqual(errors[0], { code: 'ECONNREFUSED', repeated: false });
            assert.equal(errors[1].repeated, true);
            assert.equal(errors[2].repeated, true);
            avr = new FakeAvr(); // afterEach closes it
        });

        it('sends a keepalive when the AVR is silent and drops a dead connection', async () => {
            const c = await connect({ keepaliveAfterMs: 150, deadAfterMs: 450 });
            const errors: string[] = [];
            c.on('connectError', code => errors.push(code));
            await waitFor(() => avr.received.some(r => r.cmd === 'PW?'), 2000);
            await waitFor(() => errors.includes('ETIMEDOUT'), 2000);
            assert.ok(avr.connections >= 1);
        });

        /** True if a connection came from the same local port as the one before */
        const samePortAgain = (): boolean => avr.ports.some((port, i) => i > 0 && port === avr.ports[i - 1]);

        it('uses the same local port again after a dead connection, so the AVR notices and releases it', async () => {
            await connect({ keepaliveAfterMs: 60, deadAfterMs: 120 });
            // any reconnect counts: another program can use the port by chance at the first one
            await waitFor(samePortAgain, 6000);
        });

        it('uses the same local port again after a connection error', async () => {
            await connect();
            await waitFor(() => {
                avr.sockets.at(-1)?.resetAndDestroy();
                return samePortAgain();
            }, 6000);
        });

        it('tries a free local port and the old one in turn while the old one is taken', async () => {
            const debugLog: string[] = [];
            const c = await connect({
                keepaliveAfterMs: 60,
                deadAfterMs: 120,
                reconnectMinMs: 200,
                log: { ...silentLog, debug: msg => debugLog.push(msg) },
            });
            const avrPort = (avr.server.address() as net.AddressInfo).port;
            const errors: string[] = [];
            c.on('connectError', code => errors.push(code));
            await waitFor(() => errors.length === 1);
            // the AVR refuses new connections, and another program takes the old local port
            avr.server.close();
            const other = net.createServer();
            await new Promise<void>((resolve, reject) => {
                // already in use by another program: just what this test needs
                other.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve() : reject(e)));
                other.listen(avr.ports[0], '127.0.0.1', resolve);
            });
            try {
                const triedOldPort = (): number =>
                    debugLog.filter(msg => msg.includes(`Local port ${avr.ports[0]} is not available`)).length;
                await waitFor(() => triedOldPort() >= 2 && errors.length >= 3, 6000);
                // a taken local port is no connection problem of the AVR, so it is not reported
                assert.deepEqual([...new Set(errors)], ['ETIMEDOUT', 'ECONNREFUSED']);
                avr.server.listen(avrPort, '127.0.0.1');
                await waitFor(() => c.connected);
            } finally {
                other.close();
            }
        });

        it('starts no timers after stop() while a command is being written', async () => {
            let timersAfterStop = 0;
            let stopped = false;
            const c = await connect({
                timers: {
                    ...timers,
                    setTimeout: (cb, ms) => {
                        if (stopped) {
                            timersAfterStop++;
                        }
                        return setTimeout(cb, ms);
                    },
                },
            });
            const sent = c.sendMany(['PW?', 'MV?', 'SI?']);
            c.stop();
            stopped = true;
            await sent;
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.equal(timersAfterStop, 0);
        });

        it('drops commands while disconnected instead of queuing them forever', async () => {
            const c = new DenonTelnetClient({
                host: '127.0.0.1',
                port: 1,
                minCommandInterval: 50,
                timers,
                log: silentLog,
            });
            await c.send('PW?');
            assert.equal(c.queueLength, 0);
        });
    });
});
