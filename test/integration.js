const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { tests } = require('@iobroker/testing');

/**
 * Responses recorded live on an AVR-X2200W (2026-10-27). Lines are sent with CR as terminator.
 * The NSE1 line contains 0x0A (LF) as attribute byte (cursor + folder), which used to break the line framing.
 */
const RESPONSES = {
    'SV?': ['SVOFF'],
    'PW?': ['PWON'],
    'ZM?': ['ZMOFF'],
    ZMON: ['ZMON'],
    'MU?': ['MUOFF'],
    'MV?': ['MV455', 'MVMAX 98'],
    'SI?': ['SITV', 'SVOFF'],
    'MS?': ['MSDOLBY HD+DS', 'PSDRC AUTO', 'PSLFE 00', 'PSBAS 50', 'PSTRE 50', 'PSTONE CTRL OFF'],
    'DIM ?': ['DIM OFF'],
    'VSVPM ?': ['VSVPMAUTO'],
    'CV?': ['CVFL 50', 'CVFR 50', 'CVC 50', 'CVSW 50', 'CVSW2 455', 'CVSL 50', 'CVSR 50', 'CVEND'],
    'Z2?': ['Z2OFF', 'Z2SOURCE', 'Z240'],
    Z236: ['Z236'],
    'NSFRN ?': ['NSFRN Denon AVR-X2200W'],
    'MSQUICK ?': ['MSQUICK0'],
    'Z2QUICK ?': ['Z2QUICK0'],
    'SLP?': ['SLPOFF'],
    'Z2SLP?': ['Z2SLPOFF'],
    'STBY?': ['STBY30M'],
    'ECO?': ['ECOAUTO'],
    'PSDRC ?': ['PSDRC OFF'],
    'PSRSTR ?': ['PSRSTR OFF'],
    'SD?': ['SDNO'],
    'DC?': ['DCAUTO'],
    'SSINFAISSIG ?': ['SSINFAISSIG 02'],
    'SSINFAISFSV ?': ['SSINFAISFSV 48K'],
    'SSINFSIGRES ?': ['SSINFSIGRES 009'],
    MSMOVIE: ['MSDOLBY SURROUND', 'SSSMG MOV'],
    'VSSCH ?': ['VSSCH4K'],
    'VSSC ?': ['VSSCAUTO'],
    'VSASP ?': ['VSASPFUL'],
    'SSSMG ?': ['SSSMG MUS'],
    'SSINFFRM ?': ['SSINFFRMAVR 4700-0591-4030', 'SSINFFRMDTS 3.90.50.00'],
    'SSFUN ?': ['SSFUNTV TV Audio', 'SSFUNBD Blu-ray', 'SSFUNSAT/CBL CBL/SAT', 'SSFUNMPLAY Shield', 'SSFUNEND'],
    'SSSOD ?': ['SSSODTV USE', 'SSSODBD USE', 'SSSODSAT/CBL USE', 'SSSODMPLAY USE', 'SSSODSIRIUSXM DEL', 'SSSODEND'],
    'SSQSNZMA ?': ['SSQSNZMAQS1 Movie', 'SSQSNZMAQS2 Music', 'SSQSNZMAEND'],
    'PSNEURAL ?': ['PSNEURAL ON'],
    'PSCINEMA EQ. ?': ['PSCINEMA EQ.OFF'],
    'PSLOM ?': ['PSLOM ON'],
    'PSSWR ?': ['PSSWR ON'],
    'PSDELAY ?': ['PSDELAY 000'],
    'MNZST?': ['MNZST OFF'],
    'Z2STBY?': ['Z2STBY2H'],
    'Z2HDA?': ['Z2HDA THR'],
    'VSAUDIO ?': ['VSAUDIO AMP'],
    'TMAN?': ['TMANFM'],
    'TPAN?': ['TPAN01'],
    NSE: [
        `NSE0Online Music${' '.repeat(84)}`,
        `NSE1\nFavorites${' '.repeat(86)}`,
        `NSE2\u0002Internet Radio${' '.repeat(81)}`,
        `NSE3\u0002Media Server${' '.repeat(83)}`,
        `NSE4\u0000${' '.repeat(95)}`,
        `NSE5\u0000${' '.repeat(95)}`,
        `NSE6\u0000${' '.repeat(95)}`,
        `NSE7\u0000${' '.repeat(95)}`,
        `NSE8   [    0/3    ]${' '.repeat(80)}`,
    ],
};

/**
 * Starts a fake AVR on a random local port.
 * Responses are written in small chunks to verify that lines split across TCP packets are reassembled.
 *
 * @param {(cmd: string) => string[] | undefined} respond returns the lines the AVR answers a command with
 */
function startFakeAvr(respond = cmd => RESPONSES[cmd]) {
    const received = [];
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        let buf = '';
        socket.on('error', () => {});
        socket.on('data', data => {
            buf += data.toString('latin1');
            let idx;
            while ((idx = buf.indexOf('\r')) !== -1) {
                const cmd = buf.substring(0, idx);
                buf = buf.substring(idx + 1);
                received.push(cmd);
                const answer = respond(cmd);
                if (answer) {
                    const payload = Buffer.from(answer.map(l => `${l}\r`).join(''), 'latin1');
                    for (let i = 0; i < payload.length; i += 7) {
                        socket.write(payload.subarray(i, i + 7));
                    }
                }
            }
        });
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => resolve({ server, sockets, port: server.address().port, received }));
    });
}

/**
 * AVR in standby: ignores inputs until it is switched on, starts with the previous input and misses the first
 * input command while starting
 */
function createStandbyAvr() {
    let on = false;
    let input = 'TV';
    let starting = false;
    return cmd => {
        switch (cmd) {
            case 'PW?':
                return [on ? 'PWON' : 'PWSTANDBY'];
            case 'ZM?':
                return [on ? 'ZMON' : 'ZMOFF'];
            case 'SI?':
                return [`SI${input}`];
            case 'ZMON':
                starting = !on;
                on = true;
                // order of an AVR-X2200W: the zone first, then the whole device
                return ['ZMON', 'PWON', `SI${input}`];
            case 'SIBD':
            case 'SIMPLAY':
                if (!on || starting) {
                    starting = false;
                    return undefined;
                }
                input = cmd.substring(2);
                return [cmd];
            default:
                return RESPONSES[cmd];
        }
    };
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Telnet communication with a simulated AVR-X2200W', getHarness => {
            let harness;
            let avr;

            before(async function () {
                this.timeout(60_000);
                avr = await startFakeAvr();
                harness = getHarness();
                await harness.changeAdapterConfig('denon', {
                    native: {
                        ip: '127.0.0.1',
                        pollInterval: 2_000,
                        requestInterval: 50,
                        telnetPort: avr.port,
                        // no HTTP server in the test environment
                        useHttpInfo: false,
                    },
                });
                await harness.startAdapterAndWait();
                // initial update sends ~150 queries with 50 ms pacing
                await wait(12_000);
            });

            after(async () => {
                for (const socket of avr.sockets) {
                    socket.destroy();
                }
                await new Promise(resolve => avr.server.close(() => resolve()));
            });

            async function val(id) {
                const state = await harness.states.getStateAsync(`denon.0.${id}`);
                return state ? state.val : undefined;
            }

            it('connects and detects the receiver', async () => {
                assert.equal(await val('info.connection'), true);
                assert.equal(await val('info.name'), 'Denon AVR-X2200W');
            }).timeout(10_000);

            it('parses half dB master volume', async () => {
                assert.equal(await val('main.volume'), 45.5);
                assert.equal(await val('main.volumeDb'), -34.5);
                assert.equal(await val('main.maxVolume'), 98);
            }).timeout(10_000);

            it('accepts surround modes missing in the default list and adds them', async () => {
                assert.equal(await val('main.surroundMode'), 'DOLBY HD+DS');
                const obj = await harness.objects.getObjectAsync('denon.0.main.surroundMode');
                assert.equal(obj.common.states['DOLBY HD+DS'], 'DOLBY HD+DS');
            }).timeout(10_000);

            it('stores protocol codes for brightness and video processing mode', async () => {
                assert.equal(await val('display.brightness'), 'OFF');
                assert.equal(await val('main.video.processingMode'), 'AUTO');
            }).timeout(10_000);

            it('creates channel levels only for existing speakers', async () => {
                assert.equal(await val('main.channelVolume.frontLeft'), 0);
                assert.equal(await val('main.channelVolume.subwooferTwo'), -4.5);
                const missing = await harness.objects.getObjectAsync('denon.0.main.channelVolume.topFrontLeft');
                assert.ok(!missing);
            }).timeout(10_000);

            it('writes clean display lines incl. the cursor line and creates the play buttons', async () => {
                assert.equal(await val('display.line0'), 'Online Music');
                assert.equal(await val('display.line1'), 'Favorites');
                assert.equal(await val('display.line2'), 'Internet Radio');
                assert.equal(await val('display.line4'), '');
                assert.equal(await val('display.cursorLine'), 1);
                const play = await harness.objects.getObjectAsync('denon.0.remote.play');
                assert.equal(play.common.role, 'button.play');
            }).timeout(10_000);

            it('creates only existing zones and polls the detected quick select flavor', async () => {
                const z2 = await harness.objects.getObjectAsync('denon.0.zone2.power');
                const z3 = await harness.objects.getObjectAsync('denon.0.zone3.power');
                assert.ok(z2);
                assert.ok(!z3);
                // after detection polls must not ask for zone 3 or for Marantz SMART select anymore
                const before = avr.received.length;
                await wait(5_000);
                const polled = avr.received.slice(before);
                assert.ok(polled.includes('MSQUICK ?'));
                assert.ok(!polled.includes('MSSMART ?'));
                assert.ok(!polled.includes('Z3SLP?'));
            }).timeout(15_000);

            it('uses input and quick select names of the AVR and lists only used inputs', async () => {
                const obj = await harness.objects.getObjectAsync('denon.0.main.input');
                assert.deepEqual(obj.common.states, {
                    TV: 'TV Audio',
                    BD: 'Blu-ray',
                    'SAT/CBL': 'CBL/SAT',
                    MPLAY: 'Shield',
                    // not reported by every model (e.g. AVR-X4300H), but switchable with "SIBT"
                    BT: 'Bluetooth',
                });
                const z2 = await harness.objects.getObjectAsync('denon.0.zone2.input');
                assert.ok('SOURCE' in z2.common.states);
                assert.equal(z2.common.states.MPLAY, 'Shield');
                const quick = await harness.objects.getObjectAsync('denon.0.main.quickSelect');
                assert.deepEqual(quick.common.states, { 1: 'Movie', 2: 'Music' });
            }).timeout(10_000);

            it('creates settings only after the AVR answered', async () => {
                assert.equal(await val('main.autoStandby'), '30M');
                assert.equal(await val('system.ecoMode'), 'AUTO');
                assert.equal(await val('main.audio.dynamicCompression'), 'OFF');
                assert.equal(await val('main.audio.audioRestorer'), 'OFF');
                assert.equal(await val('main.audio.inputMode'), 'NO');
                assert.equal(await val('main.audio.digitalInputMode'), 'AUTO');
                assert.equal(await val('main.audio.neuralX'), true);
                assert.equal(await val('main.audio.cinemaEq'), false);
                assert.equal(await val('main.audio.loudness'), true);
                assert.equal(await val('main.audio.subwoofer'), true);
                assert.equal(await val('main.audio.audioDelay'), 0);
                assert.equal(await val('system.allZoneStereo'), false);
                assert.equal(await val('zone2.autoStandby'), '2H');
                assert.equal(await val('zone2.hdmiAudio'), 'THR');
                assert.equal(await val('main.video.hdmiAudioOutput'), 'AMP');
                assert.equal(await val('tuner.band'), 'FM');
                assert.equal(await val('tuner.preset'), 1);
                const geq = await harness.objects.getObjectAsync('denon.0.main.audio.graphicEq');
                assert.ok(!geq, 'no answer, no state');
            }).timeout(10_000);

            it('reads firmware, video settings and the sound mode group', async () => {
                assert.equal(await val('info.firmware'), '4700-0591-4030');
                assert.equal(await val('info.firmwareDts'), '3.90.50.00');
                assert.equal(await val('main.video.hdmiResolution'), '4K');
                assert.equal(await val('main.video.analogResolution'), 'AUTO');
                assert.equal(await val('main.video.aspectRatio'), 'FUL');
                assert.equal(await val('info.soundModeGroup'), 'MUS');
            }).timeout(10_000);

            it('stores signal information as code and plain text', async () => {
                assert.equal(await val('info.audioSignalCode'), '02');
                assert.equal(await val('info.audioSignal'), 'PCM');
                assert.equal(await val('info.audioSampleRate'), '48K');
                assert.equal(await val('info.videoResolutionCode'), '009');
                assert.equal(await val('info.videoInputResolution'), 'no signal');
                assert.equal(await val('info.videoOutputResolution'), '2160p 24/25Hz');
            }).timeout(10_000);

            it('sends settings and sound mode group buttons', async () => {
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.system.ecoMode', 'Off');
                await harness.states.setStateAsync('denon.0.main.autoStandby', '60M');
                await harness.states.setStateAsync('denon.0.main.audio.dynamicCompression', 'AUTO');
                await harness.states.setStateAsync('denon.0.main.video.hdmiResolution', '1080p 24 Hz');
                await harness.states.setStateAsync('denon.0.main.audio.neuralX', false);
                await harness.states.setStateAsync('denon.0.main.soundModeMovie', true);
                await wait(1_500);
                const sent = avr.received.slice(before);
                assert.ok(sent.includes('ECOOFF'));
                assert.ok(sent.includes('STBY60M'));
                assert.ok(sent.includes('PSDRC AUTO'));
                assert.ok(sent.includes('VSSCH10P24'));
                assert.ok(sent.includes('PSNEURAL OFF'));
                assert.ok(sent.includes('MSMOVIE'));
                assert.equal(await val('info.soundModeGroup'), 'MOV');
                assert.equal(await val('main.surroundMode'), 'DOLBY SURROUND');
                const button = await harness.states.getStateAsync('denon.0.main.soundModeMovie');
                assert.equal(button.ack, true, 'button is acknowledged');
            }).timeout(10_000);

            it('selects inputs by code or by name of the AVR', async () => {
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.main.input', 'Shield');
                await harness.states.setStateAsync('denon.0.main.input', 'BD');
                await harness.states.setStateAsync('denon.0.main.quickSelect', 2);
                await wait(1_500);
                const sent = avr.received.slice(before);
                assert.ok(sent.includes('SIMPLAY'));
                assert.ok(sent.includes('SIBD'));
                assert.ok(sent.includes('MSQUICK2'));
                // The main zone is off, but switching on with an input is not enabled in the settings
                assert.ok(!sent.includes('ZMON'));
            }).timeout(10_000);

            it('handles zone 2 input SOURCE and whole step zone volumes (live AVR-X2200W)', async () => {
                assert.equal(await val('zone2.input'), 'SOURCE');
                assert.equal(await val('zone2.volume'), 40);
                assert.equal(await val('zone2.volumeDb'), -40);
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.zone2.volume', 35.5);
                await wait(1_500);
                const sent = avr.received.slice(before);
                assert.ok(sent.includes('Z236'));
                assert.ok(!sent.includes('Z2355'));
                assert.equal(await val('zone2.volume'), 36);
            }).timeout(10_000);

            it('reads the settings again when the main zone is switched on', async () => {
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.main.power', true);
                await wait(5_000);
                const sent = avr.received.slice(before);
                assert.ok(sent.includes('ZMON'));
                assert.ok(sent.includes('VSSCH ?'));
                assert.equal(await val('main.power'), true);
            }).timeout(15_000);

            it('sends user commands with protocol formatting', async () => {
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.main.volume', 40.3);
                await harness.states.setStateAsync('denon.0.main.sleepTimer', 5);
                await harness.states.setStateAsync('denon.0.main.video.processingMode', 'Movie');
                await harness.states.setStateAsync('denon.0.display.brightness', 'BRI');
                await harness.states.setStateAsync('denon.0.main.audio.bass', -2);
                await wait(1_500);
                const sent = avr.received.slice(before);
                assert.ok(sent.includes('MV405'));
                assert.ok(sent.includes('SLP005'));
                assert.ok(sent.includes('VSVPMMOVI'));
                assert.ok(sent.includes('DIM BRI'));
                assert.ok(sent.includes('PSBAS 48'));
            }).timeout(10_000);

            it('confirms rejected and ignored commands with the actual value', async () => {
                await harness.states.setStateAsync('denon.0.main.input', 'XYZ');
                // The simulated receiver does not react to this command, but answers the query which follows after 6 s,
                // or 15 s after the main zone was switched on (see above)
                await harness.states.setStateAsync('denon.0.main.audio.inputMode', 'HDMI');
                await wait(1_500);
                const input = await harness.states.getStateAsync('denon.0.main.input');
                assert.equal(input.val, 'TV');
                assert.equal(input.ack, true);
                await wait(9_000);
                const mode = await harness.states.getStateAsync('denon.0.main.audio.inputMode');
                assert.equal(mode.val, 'NO');
                assert.equal(mode.ack, true);
            }).timeout(20_000);
        });

        suite('Switch on when an input is selected', getHarness => {
            let harness;
            let avr;

            before(async function () {
                this.timeout(60_000);
                avr = await startFakeAvr(createStandbyAvr());
                harness = getHarness();
                await harness.changeAdapterConfig('denon', {
                    native: {
                        ip: '127.0.0.1',
                        // default: reading the settings again takes several seconds and must not delay anything
                        requestInterval: 100,
                        telnetPort: avr.port,
                        useHttpInfo: false,
                        powerOnWithInput: true,
                    },
                });
                await harness.startAdapterAndWait();
                await wait(12_000);
            });

            after(async () => {
                for (const socket of avr.sockets) {
                    socket.destroy();
                }
                await new Promise(resolve => avr.server.close(() => resolve()));
            });

            it('switches the receiver on and repeats the input it missed while starting', async () => {
                const power = await harness.states.getStateAsync('denon.0.main.power');
                assert.equal(power.val, false);
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.main.input', 'BD');
                await wait(2_000);
                const systemPower = await harness.states.getStateAsync('denon.0.system.power');
                assert.equal(systemPower.val, true);
                await wait(6_000);
                const sent = avr.received.slice(before).filter(cmd => /^(ZMON|SIBD)$/.test(cmd));
                assert.deepEqual(sent, ['ZMON', 'SIBD', 'SIBD']);
                const input = await harness.states.getStateAsync('denon.0.main.input');
                assert.equal(input.val, 'BD');
                assert.equal(input.ack, true);
            }).timeout(15_000);

            it('only selects the input while the receiver is on', async () => {
                const before = avr.received.length;
                await harness.states.setStateAsync('denon.0.main.input', 'MPLAY');
                await wait(1_500);
                const sent = avr.received.slice(before);
                assert.ok(sent.includes('SIMPLAY'));
                assert.ok(!sent.includes('ZMON'));
            }).timeout(10_000);
        });
    },
});
