import assert from 'node:assert/strict';
import {
    DATAPOINTS,
    DATAPOINTS_BY_ID,
    IGNORED_LINES,
    datapointObject,
    formatCommand,
    formatFrequency,
    matchLine,
    readBackQueries,
} from './datapoints';

/**
 * Shortcut: state id and value of a line
 *
 * @param line protocol line
 */
function m(line: string): [string, ioBroker.StateValue] | undefined {
    const res = matchLine(line);
    return res ? [res.dp.id, res.value] : undefined;
}

/**
 * Shortcut: commands for a write
 *
 * @param id state id
 * @param val written value
 * @param flavor quick select flavor
 */
function cmd(id: string, val: ioBroker.StateValue, flavor?: 'QUICK' | 'SMART'): string[] | string {
    const dp = DATAPOINTS_BY_ID.get(id);
    assert.ok(dp, id);
    const res = formatCommand(dp, val, undefined, flavor);
    return 'error' in res ? res.error : res.commands;
}

describe('datapoints', () => {
    describe('matchLine (lines recorded live on an AVR-X2200W)', () => {
        it('maps the core of the main zone', () => {
            assert.deepEqual(m('PWON'), ['system.power', true]);
            assert.deepEqual(m('PWSTANDBY'), ['system.power', false]);
            assert.deepEqual(m('ZMON'), ['main.power', true]);
            assert.deepEqual(m('MV455'), ['main.volume', 45.5]);
            assert.deepEqual(m('MVMAX 98'), ['main.maxVolume', 98]);
            assert.deepEqual(m('MUOFF'), ['main.mute', false]);
            assert.deepEqual(m('SITV'), ['main.input', 'TV']);
            assert.deepEqual(m('SISAT/CBL'), ['main.input', 'SAT/CBL']);
            assert.deepEqual(m('MSQUICK0'), ['main.quickSelect', 0]);
            assert.deepEqual(m('MSSMART3'), ['main.quickSelect', 3]);
            assert.deepEqual(m('SLPOFF'), ['main.sleepTimer', 0]);
            assert.deepEqual(m('SLP030'), ['main.sleepTimer', 30]);
            assert.deepEqual(m('STBY30M'), ['main.autoStandby', '30M']);
            assert.deepEqual(m('MSDOLBY HD+DS'), ['main.surroundMode', 'DOLBY HD+DS']);
            assert.deepEqual(m('MSDTS HD+NEURAL:X'), ['main.surroundMode', 'DTS HD+NEURAL:X']);
        });

        it('maps zone 2 lines which share the prefix "Z2"', () => {
            assert.deepEqual(m('Z2ON'), ['zone2.power', true]);
            assert.deepEqual(m('Z2OFF'), ['zone2.power', false]);
            assert.deepEqual(m('Z240'), ['zone2.volume', 40]);
            assert.deepEqual(m('Z2SOURCE'), ['zone2.input', 'SOURCE']);
            assert.deepEqual(m('Z2TV'), ['zone2.input', 'TV']);
            assert.deepEqual(m('Z2MUON'), ['zone2.mute', true]);
            assert.deepEqual(m('Z2QUICK0'), ['zone2.quickSelect', 0]);
            assert.deepEqual(m('Z2SLPOFF'), ['zone2.sleepTimer', 0]);
            assert.deepEqual(m('Z2STBY2H'), ['zone2.autoStandby', '2H']);
            assert.deepEqual(m('Z2HDA THR'), ['zone2.hdmiAudio', 'THR']);
            assert.deepEqual(m('Z2CVFL 50'), ['zone2.channelVolume.frontLeft', 0]);
            assert.deepEqual(m('Z2PSBAS 52'), ['zone2.audio.bass', 2]);
            // unknown zone settings must not end up as input
            assert.equal(m('Z2CVC 50'), undefined);
        });

        it('maps audio settings incl. the ones new in 2.0', () => {
            assert.deepEqual(m('PSBAS 50'), ['main.audio.bass', 0]);
            assert.deepEqual(m('PSTONE CTRL OFF'), ['main.audio.toneControl', false]);
            assert.deepEqual(m('PSMULTEQ:AUDYSSEY'), ['main.audio.multEq', 'AUDYSSEY']);
            assert.deepEqual(m('PSREFLEV 5'), ['main.audio.referenceLevel', 5]);
            assert.deepEqual(m('PSLFE 10'), ['main.audio.lfe', -10]);
            assert.deepEqual(m('PSLFE 00'), ['main.audio.lfe', 0]);
            assert.deepEqual(m('PSSWL ON'), ['main.audio.subwooferLevelAdjust', true]);
            assert.deepEqual(m('PSSWL 455'), ['main.audio.subwooferLevel', -4.5]);
            assert.deepEqual(m('PSSWL2 50'), ['main.audio.subwoofer2Level', 0]);
            assert.deepEqual(m('PSDIL OFF'), ['main.audio.dialogLevelAdjust', false]);
            assert.deepEqual(m('PSDIL 505'), ['main.audio.dialogLevel', 0.5]);
            assert.deepEqual(m('PSDEH MED'), ['main.audio.dialogEnhancer', 'MED']);
            assert.deepEqual(m('PSFRONT A+B'), ['main.audio.frontSpeaker', 'A+B']);
            assert.deepEqual(m('PSFRONT SPB'), ['main.audio.frontSpeaker', 'SPB']);
            // Marantz Cinema protocols
            assert.deepEqual(m('PSMDAX HI'), ['main.audio.mdax', 'HI']);
            assert.deepEqual(m('PSBSC 16'), ['main.audio.bassSync', 16]);
            assert.deepEqual(m('PSDACFIL MODE2'), ['main.audio.dacFilter', 'MODE2']);
            assert.deepEqual(m('PSIMAX AUTO'), ['main.audio.imax', 'AUTO']);
            assert.deepEqual(m('PSIMAXAUD MANUAL'), ['main.audio.imaxAudio', 'MANUAL']);
            assert.deepEqual(m('PSIMAXHPF 080'), ['main.audio.imaxHighPass', '080']);
            assert.deepEqual(m('PSIMAXLPF 120'), ['main.audio.imaxLowPass', '120']);
            assert.deepEqual(m('PSIMAXSWM ON'), ['main.audio.imaxSubwoofer', true]);
            assert.deepEqual(m('PSIMAXSWO L+M'), ['main.audio.imaxSubwooferOutput', 'L+M']);
            assert.deepEqual(m('ILB DAR'), ['display.illumination', 'DAR']);
            assert.deepEqual(m('OPALSSET ON'), ['main.audio.autoLipSync', true]);
            assert.deepEqual(m('BTTX ON'), ['main.audio.bluetoothTransmitter', true]);
            assert.deepEqual(m('BTTX SP'), ['main.audio.bluetoothOutput', 'SP']);
            assert.deepEqual(m('BTLEV 80'), ['main.audio.bluetoothLevel', 0]);
            assert.deepEqual(m('BTLEV 30'), ['main.audio.bluetoothLevel', -50]);
            assert.deepEqual(m('BTLEV 90'), ['main.audio.bluetoothLevel', 10]);
            assert.deepEqual(m('TPANOFF'), ['tuner.preset', 0]);
            assert.deepEqual(m('TPAN05'), ['tuner.preset', 5]);
            assert.deepEqual(m('PSNEURAL ON'), ['main.audio.neuralX', true]);
            assert.deepEqual(m('PSCINEMA EQ.OFF'), ['main.audio.cinemaEq', false]);
            assert.deepEqual(m('PSGEQ OFF'), ['main.audio.graphicEq', false]);
            assert.deepEqual(m('PSHEQ OFF'), ['main.audio.headphoneEq', false]);
            assert.deepEqual(m('PSLOM ON'), ['main.audio.loudness', true]);
            assert.deepEqual(m('PSSWR ON'), ['main.audio.subwoofer', true]);
            assert.deepEqual(m('PSDELAY 000'), ['main.audio.audioDelay', 0]);
            assert.deepEqual(m('SDARC'), ['main.audio.inputMode', 'ARC']);
            assert.deepEqual(m('DCAUTO'), ['main.audio.digitalInputMode', 'AUTO']);
        });

        it('maps channel levels, video, system, tuner', () => {
            assert.deepEqual(m('CVFL 50'), ['main.channelVolume.frontLeft', 0]);
            assert.deepEqual(m('CVSW2 455'), ['main.channelVolume.subwooferTwo', -4.5]);
            assert.equal(m('CVEND'), undefined);
            assert.deepEqual(m('VSSCH4K'), ['main.video.hdmiResolution', '4K']);
            assert.deepEqual(m('VSSCAUTO'), ['main.video.analogResolution', 'AUTO']);
            assert.deepEqual(m('VSMONIAUTO'), ['main.video.monitor', 'AUTO']);
            assert.deepEqual(m('VSVPMAUTO'), ['main.video.processingMode', 'AUTO']);
            assert.deepEqual(m('VSAUDIO AMP'), ['main.video.hdmiAudioOutput', 'AMP']);
            assert.deepEqual(m('PVOFF'), ['main.video.pictureMode', 'OFF']);
            assert.equal(m('PVCN 050'), undefined);
            assert.deepEqual(m('ECOAUTO'), ['system.ecoMode', 'AUTO']);
            assert.deepEqual(m('MNZST OFF'), ['system.allZoneStereo', false]);
            assert.deepEqual(m('MNMEN OFF'), ['remote.menu', false]);
            assert.deepEqual(m('DIM DIM'), ['display.brightness', 'DIM']);
            assert.deepEqual(m('SSSMG MOV'), ['info.soundModeGroup', 'MOV']);
            assert.deepEqual(m('NSFRN Denon AVR-X2200W'), ['info.name', 'Denon AVR-X2200W']);
            assert.deepEqual(m('TFAN008750'), ['tuner.frequency', 87.5]);
            assert.deepEqual(m('TFANNAMEWDR 2'), ['tuner.stationName', 'WDR 2']);
            assert.deepEqual(m('TMANFM'), ['tuner.band', 'FM']);
            assert.deepEqual(m('TMANAUTO'), ['tuner.tuningMode', 'AUTO']);
            assert.deepEqual(m('TPAN01'), ['tuner.preset', 1]);
        });

        it('does not map answers which are no surround mode', () => {
            assert.equal(m('MSQUICK1 MEMORY'), undefined);
        });
    });

    describe('formatCommand', () => {
        it('formats the core commands', () => {
            assert.deepEqual(cmd('main.power', true), ['ZMON']);
            assert.deepEqual(cmd('system.power', false), ['PWSTANDBY']);
            assert.deepEqual(cmd('main.volume', 40.3), ['MV405']);
            assert.deepEqual(cmd('main.volumeDb', -40), ['MV40']);
            assert.deepEqual(cmd('zone2.volume', 35.5), ['Z236']);
            assert.deepEqual(cmd('zone2.volumeDb', -45), ['Z235']);
            assert.deepEqual(cmd('main.mute', true), ['MUON']);
            assert.deepEqual(cmd('zone2.mute', false), ['Z2MUOFF']);
            assert.deepEqual(cmd('main.input', 'TV'), ['SITV']);
            assert.deepEqual(cmd('main.input', 'Blu-ray'), ['SIBD']);
            assert.deepEqual(cmd('zone2.input', 'SOURCE'), ['Z2SOURCE']);
            assert.deepEqual(cmd('main.sleepTimer', 5), ['SLP005']);
            assert.deepEqual(cmd('zone2.sleepTimer', 0), ['Z2SLPOFF']);
            assert.deepEqual(cmd('main.volumeUp', true), ['MVUP']);
            assert.deepEqual(cmd('main.volumeUp', false), []);
        });

        it('accepts known inputs missing in the list reported by the AVR', () => {
            const dp = DATAPOINTS_BY_ID.get('main.input')!;
            const reported = { TV: 'TV Audio', NET: 'HEOS Music' };
            assert.deepEqual(formatCommand(dp, 'BT', reported), { commands: ['SIBT'] });
            assert.deepEqual(formatCommand(dp, 'NET', reported), { commands: ['SINET'] });
            assert.ok('error' in formatCommand(dp, 'XYZ', reported));
        });

        it('sends quick select for the detected brand', () => {
            assert.deepEqual(cmd('main.quickSelect', 2, 'QUICK'), ['MSQUICK2']);
            assert.deepEqual(cmd('zone2.quickSelect', 1, 'SMART'), ['Z2SMART1']);
            assert.deepEqual(cmd('main.quickSelect', 3), ['MSQUICK3', 'MSSMART3']);
            assert.equal(typeof cmd('main.quickSelect', 9), 'string');
        });

        it('formats settings', () => {
            assert.deepEqual(cmd('main.audio.bass', -2), ['PSBAS 48']);
            assert.deepEqual(cmd('zone2.audio.treble', 1.5), ['Z2PSTRE 515']);
            assert.deepEqual(cmd('main.audio.lfe', -10), ['PSLFE 10']);
            assert.deepEqual(cmd('main.audio.lfe', 0), ['PSLFE 00']);
            assert.deepEqual(cmd('main.audio.referenceLevel', 10), ['PSREFLEV 10']);
            assert.deepEqual(cmd('main.audio.containment', 3), ['PSCNTAMT 03']);
            assert.deepEqual(cmd('main.audio.audioDelay', 40), ['PSDELAY 040']);
            assert.deepEqual(cmd('main.audio.dialogEnhancer', 'High'), ['PSDEH HIGH']);
            assert.deepEqual(cmd('main.audio.frontSpeaker', 'SPB'), ['PSFRONT SPB']);
            assert.deepEqual(cmd('main.audio.frontSpeaker', 'A+B'), ['PSFRONT A+B']);
            assert.deepEqual(cmd('main.audio.mdax', 'MED'), ['PSMDAX MED']);
            assert.deepEqual(cmd('main.audio.bassSync', 8), ['PSBSC 08']);
            assert.deepEqual(cmd('main.audio.imaxHighPass', '100'), ['PSIMAXHPF 100']);
            assert.deepEqual(cmd('main.audio.imaxSubwoofer', false), ['PSIMAXSWM OFF']);
            assert.deepEqual(cmd('display.illumination', 'Auto'), ['ILB AUTO']);
            assert.deepEqual(cmd('main.audio.autoLipSync', true), ['OPALSSET ON']);
            assert.deepEqual(cmd('main.audio.bluetoothTransmitter', false), ['BTTX OFF']);
            assert.deepEqual(cmd('main.audio.bluetoothOutput', 'BT'), ['BTTX BT']);
            assert.deepEqual(cmd('main.audio.bluetoothLevel', -6), ['BTLEV 74']);
            assert.deepEqual(cmd('main.audio.cinemaEq', true), ['PSCINEMA EQ.ON']);
            assert.deepEqual(cmd('main.audio.multEq', 'Flat'), ['PSMULTEQ:FLAT']);
            assert.deepEqual(cmd('main.video.hdmiResolution', '1080p 24 Hz'), ['VSSCH10P24']);
            assert.deepEqual(cmd('main.video.processingMode', 'Movie'), ['VSVPMMOVI']);
            assert.deepEqual(cmd('display.brightness', 'BRI'), ['DIM BRI']);
            assert.deepEqual(cmd('main.channelVolume.frontLeft', -1.5), ['CVFL 485']);
            assert.deepEqual(cmd('tuner.frequency', 106.9), ['TFAN010690']);
            assert.deepEqual(cmd('netAudio.loadPreset', 3), ['NSB03']);
            assert.equal(typeof cmd('main.surroundMode', 'invalid mode'), 'string');
            assert.equal(typeof cmd('info.soundModeGroup', 'MOV'), 'string');
        });

        it('rejects numbers which do not fit the format, but leaves the limits to the receiver', () => {
            assert.equal(typeof cmd('tuner.preset', 100), 'string');
            assert.equal(typeof cmd('main.audio.audioDelay', 1000), 'string');
            assert.equal(typeof cmd('netAudio.loadPreset', 'abc'), 'string');
            assert.deepEqual(cmd('netAudio.loadPreset', 0), ['NSB00']);
            assert.deepEqual(cmd('main.audio.audioDelay', 500), ['PSDELAY 500']);
        });

        it('formats tuner frequencies', () => {
            assert.equal(formatFrequency(87.5), '008750');
            assert.equal(formatFrequency(522), '052200');
            assert.equal(formatFrequency(0), undefined);
        });
    });

    describe('readBackQueries', () => {
        const queries = (id: string, flavor?: 'QUICK' | 'SMART'): string[] =>
            readBackQueries(DATAPOINTS_BY_ID.get(id)!, flavor);

        it('finds the query of a datapoint', () => {
            assert.deepEqual(queries('system.power'), ['PW?']);
            assert.deepEqual(queries('main.power'), ['ZM?']);
            assert.deepEqual(queries('main.volume'), ['MV?']);
            assert.deepEqual(queries('main.volumeDb'), ['MV?']);
            assert.deepEqual(queries('main.surroundMode'), ['MS?']);
            assert.deepEqual(queries('zone2.volumeDb'), ['Z2?']);
            assert.deepEqual(queries('zone2.mute'), ['Z2MU?']);
            assert.deepEqual(queries('zone3.channelVolume.frontLeft'), ['Z3CV?']);
            assert.deepEqual(queries('main.channelVolume.subwooferTwo'), ['CV?']);
            assert.deepEqual(queries('main.audio.subwoofer2Level'), ['PSSWL ?']);
            assert.deepEqual(queries('main.audio.imaxHighPass'), ['PSIMAXHPF ?']);
            assert.deepEqual(queries('main.audio.autoLipSync'), ['OPALS ?']);
            assert.deepEqual(queries('main.audio.multEq'), ['PSMULTEQ: ?']);
            assert.deepEqual(queries('main.video.hdmiResolution'), ['VSSCH ?']);
            assert.deepEqual(queries('tuner.frequency'), ['TFAN?']);
        });

        it('asks for the quick select flavor of the brand', () => {
            assert.deepEqual(queries('main.quickSelect', 'SMART'), ['MSSMART ?']);
            assert.deepEqual(queries('zone2.quickSelect', 'QUICK'), ['Z2QUICK ?']);
            assert.deepEqual(queries('main.quickSelect'), ['MSQUICK ?', 'MSSMART ?']);
        });

        it('only lacks a query for the commands the receiver never confirms', () => {
            const without = DATAPOINTS.filter(
                dp => dp.common.write !== false && dp.kind !== 'button' && !readBackQueries(dp).length,
            );
            assert.deepEqual(
                without.map(dp => dp.id),
                ['netAudio.loadPreset', 'netAudio.savePreset'],
            );
        });
    });

    describe('objects', () => {
        it('uses roles of the official ioBroker role list only', () => {
            const official = new Set([
                'state',
                'text',
                'json',
                'value',
                'value.volume',
                'level',
                'level.volume',
                'level.bass',
                'level.treble',
                'level.frequency',
                'level.timer.sleep',
                'switch',
                'switch.power',
                'switch.power.zone',
                'indicator',
                'button',
                'button.volume.up',
                'button.volume.down',
                'button.play',
                'button.pause',
                'button.next',
                'button.prev',
                'media.mute',
                'media.input',
                'info.name',
            ]);
            for (const dp of DATAPOINTS) {
                const role = datapointObject(dp).common.role;
                assert.equal(official.has(role), true, `${dp.id}: ${role}`);
            }
        });

        it('creates buttons as write only and read only states without write', () => {
            const btn = datapointObject(DATAPOINTS_BY_ID.get('remote.up')!).common;
            assert.partialDeepStrictEqual(btn, { type: 'boolean', read: false, write: true, role: 'button' });
            const max = datapointObject(DATAPOINTS_BY_ID.get('main.maxVolume')!).common;
            assert.partialDeepStrictEqual(max, { write: false, role: 'value.volume' });
        });

        it('links every dependent state to an existing one', () => {
            for (const dp of DATAPOINTS) {
                if (dp.with && dp.with !== 'display.line0') {
                    assert.equal(DATAPOINTS_BY_ID.has(dp.with), true, `${dp.id} -> ${dp.with}`);
                }
            }
        });
    });

    describe('IGNORED_LINES', () => {
        it('ignores option bit masks of Marantz Cinema models', () => {
            assert.equal(IGNORED_LINES.test('OPINFINS 11111111111111000000'), true);
            assert.equal(IGNORED_LINES.test('OPINFASP 11111100000000000000000000000000'), true);
            assert.equal(IGNORED_LINES.test('OPALSDSP OFF'), true);
            assert.equal(IGNORED_LINES.test('OPALSVAL 000'), true);
            assert.equal(IGNORED_LINES.test('OPALSSET ON'), false);
            assert.equal(IGNORED_LINES.test('PSDEH OFF'), false);
        });
    });
});
