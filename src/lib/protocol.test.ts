import assert from 'node:assert/strict';
import {
    cleanDisplayText,
    DISPLAY_ATTR_CURSOR,
    DISPLAY_ATTR_FOLDER,
    dbToLevel,
    formatSleepTimer,
    formatVolume,
    formatZoneVolume,
    levelToDb,
    paramOf,
    parseChannelVolume,
    parseDisplayLine,
    parseSignalInfo,
    parseVideoResolution,
    parseVolume,
} from './protocol';

describe('protocol', () => {
    describe('parseVolume / formatVolume', () => {
        it('parses whole and half dB steps (spec rule I)', () => {
            assert.equal(parseVolume('80'), 80);
            assert.equal(parseVolume('805'), 80.5);
            assert.equal(parseVolume('455'), 45.5);
            assert.equal(parseVolume('005'), 0.5);
            assert.equal(parseVolume('00'), 0);
            assert.equal(parseVolume('98'), 98);
        });

        it('rejects non numeric parameters', () => {
            assert.equal(parseVolume('MAX 98'), undefined);
            assert.equal(parseVolume(''), undefined);
            assert.equal(parseVolume('UP'), undefined);
        });

        it('formats volumes with 0.5 rounding and leading zero', () => {
            assert.equal(formatVolume(45.5), '455');
            assert.equal(formatVolume(45.4), '455');
            assert.equal(formatVolume(45.2), '45');
            assert.equal(formatVolume(5), '05');
            assert.equal(formatVolume(0.5), '005');
            assert.equal(formatVolume(0), '00');
        });

        it('formats zone volumes in whole steps (Z2355 is ignored by the AVR-X2200W)', () => {
            assert.equal(formatZoneVolume(35.5), '36');
            assert.equal(formatZoneVolume(35.4), '35');
            assert.equal(formatZoneVolume(5), '05');
            assert.equal(formatZoneVolume(120), '98');
        });

        it('clamps out of range volumes', () => {
            assert.equal(formatVolume(-3), '00');
            assert.equal(formatVolume(120), '98');
            assert.equal(formatVolume(Number.NaN), '00');
        });

        it('roundtrips every 0.5 step', () => {
            for (let v = 0; v <= 98; v += 0.5) {
                assert.equal(parseVolume(formatVolume(v)), v);
            }
        });
    });

    describe('levels (50 = 0 dB)', () => {
        it('converts levels to dB', () => {
            assert.equal(levelToDb('50'), 0);
            assert.equal(levelToDb('38'), -12);
            assert.equal(levelToDb('62'), 12);
            assert.equal(levelToDb('505'), 0.5);
            assert.equal(levelToDb('495'), -0.5);
        });

        it('converts dB to levels', () => {
            assert.equal(dbToLevel(0), '50');
            assert.equal(dbToLevel(-12), '38');
            assert.equal(dbToLevel(0.5), '505');
            assert.equal(dbToLevel(-0.5), '495');
        });
    });

    describe('parseChannelVolume', () => {
        it('parses channel levels incl. channels with digits', () => {
            assert.deepEqual(parseChannelVolume('CVFL 50'), {
                type: 'level',
                channelCode: 'FL',
                stateSuffix: 'FrontLeft',
                db: 0,
            });
            assert.partialDeepStrictEqual(parseChannelVolume('CVSW2 455'), {
                channelCode: 'SW2',
                stateSuffix: 'SubwooferTwo',
                db: -4.5,
            });
            assert.partialDeepStrictEqual(parseChannelVolume('CVC 50'), { stateSuffix: 'Center' });
        });

        it('recognizes the list terminator CVEND (was logged as unknown channel before)', () => {
            assert.deepEqual(parseChannelVolume('CVEND'), { type: 'end' });
        });

        it('reports unknown channels without suffix', () => {
            assert.partialDeepStrictEqual(parseChannelVolume('CVXYZ 50'), {
                channelCode: 'XYZ',
                stateSuffix: undefined,
            });
        });
    });

    describe('display lines (live data AVR-X2200W)', () => {
        it('parses the title line without attribute byte', () => {
            const line = parseDisplayLine(`NSE0Online Music${' '.repeat(84)}`);
            assert.deepEqual(line, { index: 0, text: 'Online Music', attributes: undefined });
        });

        it('parses list lines with attribute byte', () => {
            const line = parseDisplayLine(`NSE2\u0002Internet Radio${' '.repeat(81)}`);
            assert.equal(line?.text, 'Internet Radio');
            assert.equal(line?.attributes, DISPLAY_ATTR_FOLDER);
        });

        it('parses the cursor line whose attribute byte is LF (0x0A)', () => {
            const line = parseDisplayLine(`NSE1\nFavorites${' '.repeat(86)}`);
            assert.equal(line?.text, 'Favorites');
            assert.equal(line?.attributes, DISPLAY_ATTR_CURSOR | DISPLAY_ATTR_FOLDER);
        });

        it('removes NUL padding and control characters', () => {
            assert.equal(parseDisplayLine(`NSE4\u0000${' '.repeat(95)}`)?.text, '');
            assert.equal(parseDisplayLine(`NSE1\u0004Keine Verbindung${' '.repeat(79)}`)?.text, 'Keine Verbindung');
            assert.equal(parseDisplayLine(`NSE0\u0000${' '.repeat(95)}`)?.text, '');
        });

        it('keeps the page indicator line', () => {
            assert.equal(parseDisplayLine('NSE8$  [    1/1    ]      ')?.text, '$  [    1/1    ]');
        });

        it('ignores a bare NSE', () => {
            assert.equal(parseDisplayLine('NSE'), undefined);
        });

        it('cleanDisplayText cuts at the first NUL', () => {
            assert.equal(cleanDisplayText('Song\u0000garbage'), 'Song');
        });
    });

    describe('paramOf / signal info', () => {
        it('splits prefix and parameter', () => {
            assert.equal(paramOf('STBY30M', 'STBY'), '30M');
            assert.equal(paramOf('PSDRC AUTO', 'PSDRC'), 'AUTO');
            assert.equal(paramOf('ECOAUTO', 'ECO'), 'AUTO');
            assert.equal(paramOf('DIM BRI', 'DIM'), 'BRI');
            assert.equal(paramOf('VSVPMAUTO', 'VSVPM'), 'AUTO');
            assert.equal(paramOf('MVMAX 98', 'ECO'), undefined);
        });

        it('parses SSINF responses', () => {
            assert.deepEqual(parseSignalInfo('SSINFAISFSV 48K'), { key: 'AISFSV', value: '48K' });
            assert.deepEqual(parseSignalInfo('SSINFAISSIG 09'), { key: 'AISSIG', value: '09' });
            assert.deepEqual(parseSignalInfo('SSINFSIGRES 099'), { key: 'SIGRES', value: '099' });
            assert.deepEqual(parseSignalInfo('SSINFAISFSV NON'), { key: 'AISFSV', value: 'NON' });
        });
    });

    describe('formatSleepTimer', () => {
        it('formats minutes with 3 digits', () => {
            assert.equal(formatSleepTimer(0), 'OFF');
            assert.equal(formatSleepTimer(5), '005');
            assert.equal(formatSleepTimer(30), '030');
            assert.equal(formatSleepTimer(120), '120');
            assert.equal(formatSleepTimer(121), undefined);
        });
    });
});

describe('parseVideoResolution', () => {
    it('decodes the 3 digit code of the AVR-X2200W (verified live 2026-10-28)', () => {
        assert.deepEqual(parseVideoResolution('077'), { input: '1080p', output: '1080p' });
        assert.deepEqual(parseVideoResolution('088'), { input: '1080p 24Hz', output: '1080p 24Hz' });
        assert.deepEqual(parseVideoResolution('099'), { input: '2160p 24/25Hz', output: '2160p 24/25Hz' });
        assert.deepEqual(parseVideoResolution('009'), { input: 'no signal', output: '2160p 24/25Hz' });
        assert.deepEqual(parseVideoResolution('000'), { input: 'no signal', output: 'no signal' });
        assert.deepEqual(parseVideoResolution('066'), { input: '720p', output: '720p' });
        assert.deepEqual(parseVideoResolution('022'), { input: '480p/576p', output: '480p/576p' });
    });

    it('decodes A as 2160p 50/60 Hz (NVIDIA Shield at 4K 59.94 Hz)', () => {
        assert.deepEqual(parseVideoResolution('0AA'), { input: '2160p 50/60Hz', output: '2160p 50/60Hz' });
    });

    it('reports digits which are not verified yet with the raw digit', () => {
        assert.deepEqual(parseVideoResolution('033'), { input: 'unknown (3)', output: 'unknown (3)' });
    });

    it('decodes the I/O format of newer models', () => {
        assert.deepEqual(parseVideoResolution('I1080p60'), { input: '1080p60' });
        assert.deepEqual(parseVideoResolution('O2160p60'), { output: '2160p60' });
        assert.deepEqual(parseVideoResolution('I---'), { input: 'no signal' });
    });

    it('rejects other values', () => {
        assert.equal(parseVideoResolution('NON'), undefined);
        assert.equal(parseVideoResolution(''), undefined);
    });
});
