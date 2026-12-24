import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { type ScanTimers, ssdpScan } from './upnp';

/** UDP socket without network. Like the real one it throws if it is closed twice. */
class FakeSocket extends EventEmitter {
    public closed = false;
    public unref(): void {}
    public bind(): void {}
    public close(): void {
        if (this.closed) {
            throw new Error('Not running');
        }
        this.closed = true;
    }
}

describe('ssdpScan', () => {
    const original = { createSocket: dgram.createSocket, networkInterfaces: os.networkInterfaces };
    let sockets: FakeSocket[];
    let timer: (() => void) | undefined;
    const timers: ScanTimers = {
        setTimeout: cb => {
            timer = cb;
            return 1;
        },
        clearTimeout: () => (timer = undefined),
    };

    beforeEach(() => {
        sockets = [];
        timer = undefined;
        Object.assign(dgram, {
            createSocket: () => {
                const socket = new FakeSocket();
                sockets.push(socket);
                return socket;
            },
        });
        const address = { family: 'IPv4', internal: false };
        Object.assign(os, {
            networkInterfaces: () => ({
                eth0: [{ ...address, address: '192.168.1.2' }],
                eth1: [{ ...address, address: '192.168.2.2' }],
            }),
        });
    });

    afterEach(() => {
        Object.assign(dgram, { createSocket: original.createSocket });
        Object.assign(os, { networkInterfaces: original.networkInterfaces });
    });

    it('closes the sockets of all interfaces at the end', () => {
        let calls = 0;
        ssdpScan(
            'x',
            true,
            1_000,
            () => calls++,
            timers,
            () => {},
        );
        assert.equal(sockets.length, 2);
        timer!();
        assert.deepEqual(
            sockets.map(s => s.closed),
            [true, true],
        );
        assert.equal(calls, 1);
    });

    it('closes all sockets if one interface fails, and reports the error once', () => {
        const errors: unknown[] = [];
        ssdpScan(
            'x',
            true,
            1_000,
            err => errors.push(err),
            timers,
            () => {},
        );
        const error = new Error('EADDRINUSE');
        sockets[1].emit('error', error);
        sockets[0].emit('error', new Error('late'));
        assert.deepEqual(
            sockets.map(s => s.closed),
            [true, true],
        );
        assert.deepEqual(errors, [error]);
        assert.equal(timer, undefined);
    });

    it('can be stopped without a result', () => {
        let calls = 0;
        const stop = ssdpScan(
            'x',
            true,
            1_000,
            () => calls++,
            timers,
            () => {},
        );
        stop();
        stop();
        assert.deepEqual(
            sockets.map(s => s.closed),
            [true, true],
        );
        assert.equal(timer, undefined);
        assert.equal(calls, 0);
    });
});
