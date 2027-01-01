import * as utils from '@iobroker/adapter-core';
import { DenonTelnetClient, isPowerOnCommand, type CommandPriority } from './lib/telnet';
import { CommandConfirmation } from './lib/confirm';
import { InputPowerOn } from './lib/inputpoweron';
import * as protocol from './lib/protocol';
import { type DeviceInfo, fetchDeviceInfo } from './lib/deviceinfo';
import {
    CHANNELS,
    type CommandResult,
    CORE_QUERIES,
    type Datapoint,
    DATAPOINTS_BY_ID,
    datapointObject,
    DEFAULT_INPUTS,
    DEPENDENT_DATAPOINTS,
    formatCommand,
    IGNORED_LINES,
    type LineMatch,
    matchLine,
    NAME_QUERIES,
    readBackQueries,
    SETTING_QUERIES,
    ZONE_SOURCE_INPUT,
} from './lib/datapoints';
import {
    AUDIO_SIGNAL_OBJECT,
    audioSignalText,
    DEVICE_INFO_STATES,
    displayObjects,
    FIRMWARE_QUERY,
    FIRMWARE_STATES,
    SIGNAL_INFO_QUERIES,
    SIGNAL_INFO_STATES,
    VIDEO_RESOLUTION_STATES,
} from './lib/info';
import { tr } from './lib/names';
import * as helper from './lib/utils';
import * as states from './lib/states';
import { ssdpScan } from './lib/upnp';

type AvrType = 'US' | 'DE';

/** A refused connection is reported as telnet conflict only if it lasts longer than this */
const REFUSED_WARN_AFTER_MS = 30_000;

/** Channels and states of the object tree of versions < 2.0.0-alpha.8, removed once */
const OLD_TREE = ['settings', 'zoneMain', 'zone2', 'zone3', 'display', 'tuner'];
const OLD_STATES = ['info.friendlyName', 'info.onlinePresets'];

/** Expert states (always present, see io-package.json) */
const EXPERT_COMMAND = 'expert.command';
const EXPERT_PATTERN = 'expert.readingPattern';
const EXPERT_RESULT = 'expert.readingResult';

/** Texts for the discovery result on the configuration page */
const DISCOVERY_TEXT: Record<string, { found: string; none: string }> = {
    en: { found: 'Found in your network:', none: 'No receiver found automatically. Please enter the IP address.' },
    de: { found: 'Im Netzwerk gefunden:', none: 'Kein Receiver automatisch gefunden. Bitte die IP-Adresse eintragen.' },
    ru: { found: 'Найдено в сети:', none: 'Ресивер не найден автоматически. Введите IP-адрес.' },
    pt: { found: 'Encontrado na rede:', none: 'Nenhum recetor encontrado automaticamente. Introduza o endereço IP.' },
    nl: { found: 'Gevonden in het netwerk:', none: 'Geen receiver automatisch gevonden. Voer het IP-adres in.' },
    fr: {
        found: 'Trouvé sur le réseau :',
        none: "Aucun récepteur trouvé automatiquement. Veuillez saisir l'adresse IP.",
    },
    it: { found: 'Trovato nella rete:', none: "Nessun ricevitore trovato automaticamente. Inserire l'indirizzo IP." },
    es: {
        found: 'Encontrado en la red:',
        none: 'No se ha encontrado ningún receptor automáticamente. Introduzca la dirección IP.',
    },
    pl: { found: 'Znaleziono w sieci:', none: 'Nie znaleziono automatycznie amplitunera. Wprowadź adres IP.' },
    uk: { found: 'Знайдено в мережі:', none: 'Ресивер не знайдено автоматично. Введіть IP-адресу.' },
    'zh-cn': { found: '在网络中找到：', none: '未自动找到接收机，请输入 IP 地址。' },
};

class Denon extends utils.Adapter {
    /**
     * Queries of multi zone amplifiers (DENON POA-3012CI, receiver type "US"). AV receivers do not answer them,
     * so they are only sent if such an amplifier was detected.
     */
    private readonly usUpdateCommands = [
        'PW00?',
        'SD00?',
        ...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].flatMap(z => [
            `SV${z}?`,
            `SF${z}?`,
            `SI${z}?`,
        ]),
        ...['02', '04', '06', '08', '10', '12'].flatMap(z => [
            `SO${z}?`,
            `ST${z}?`,
            `TI${z}?`,
            `AI${z}?`,
            `PR${z}PR?`,
            `PR${z}OH?`,
        ]),
        'ST00?',
        'TI00?',
        'PR00TR?',
        'PR00IN?',
        'PR00TM?',
    ];

    /** Will be set after ready */
    private telnet: DenonTelnetClient | null = null;
    /** Will be set after ready */
    private avrHost!: string;
    /** Will be set after ready */
    private pollInterval!: number;
    private pollTimer: ioBroker.Timeout | undefined;
    private nameListTimer: ioBroker.Timeout | undefined;
    /** Serializes the processing of incoming lines, so states are updated in the order the AVR sent them */
    private lineChain: Promise<void> = Promise.resolve();
    /** Cached expert reading pattern, avoids a state read for every incoming line */
    private expertRegex: RegExp | null = null;
    /** True if the AVR answered with MSSMART (Marantz) instead of MSQUICK (Denon) */
    private quickSelectPrefix: 'QUICK' | 'SMART' | undefined;
    /** Set in onUnload, no new timers afterwards */
    private unloading = false;
    /** Last reported power of the main zone, undefined until the first answer */
    private mainZoneOn: boolean | undefined;
    /** Cache of id|value pairs already present in common.states */
    private readonly knownStateValues = new Set<string>();
    private receiverType?: AvrType;
    /** Result of the HTTP identification, undefined if disabled or not reachable */
    private deviceInfo?: DeviceInfo;
    /** Ids of objects already ensured in this run */
    private readonly ensuredObjects = new Set<string>();
    /** True once the AVR answered a signal info query, then these are polled too */
    private signalInfoSupported = false;
    /** True once the AVR sent display lines (network audio without HEOS) */
    private displaySupported = false;
    /** Zones 2/3 which answered */
    private readonly zonesSeen = new Set<number>();
    /** Input names from the AVR menu (SSFUN), key = protocol code */
    private readonly inputNames = new Map<string, string>();
    /** Used (USE) or hidden (DEL) inputs (SSSOD), key = protocol code */
    private readonly inputUsage = new Map<string, boolean>();
    /** Quick select names (SSQSNZMA), key = number */
    private readonly quickNames = new Map<string, string>();
    /** Timestamp of the first refused connection attempt in a row, 0 = none */
    private refusedSince = 0;
    /** True once a command could not be sent, reset when the connection is established */
    private notConnectedWarned = false;
    /** States for which an unconfirmed command was already reported as warning */
    private readonly notConfirmedWarned = new Set<string>();
    /** Functions which end the running device searches */
    private readonly runningScans = new Set<() => void>();
    /** Confirms commands which the receiver does not confirm by itself */
    private readonly confirmation = new CommandConfirmation({
        getState: id => this.getStateAsync(id),
        setConfirmed: async (id, val) => {
            await this.setState(id, val, true);
        },
        sendQueries: queries => this.sendRequests(queries, 'high'),
        enqueue: fn => this.enqueue(fn),
        // Some receivers only answer PW? in standby. Until the receiver type is known all other lines are dropped, so
        // a missing report does not mean that a command was ignored.
        isConnected: () => !!this.receiverType && !!this.telnet?.connected,
        onNotConfirmed: id => this.reportNotConfirmed(id),
        setTimeout: (cb, ms) => this.setTimeout(cb, ms),
        clearTimeout: handle => this.clearTimeout(handle as ioBroker.Timeout),
    });
    /** Switches a zone on when an input is selected (only used if enabled in the settings) */
    private readonly inputPowerOn = new InputPowerOn({
        lastReported: id => this.confirmation.lastReported(id),
        send: commands => this.sendRequests(commands, 'high'),
        setTimeout: (cb, ms) => this.setTimeout(cb, ms),
        clearTimeout: handle => this.clearTimeout(handle as ioBroker.Timeout),
    });

    /**
     * @param options adapter options
     */
    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'denon' });

        this.on('stateChange', this.onStateChange.bind(this));
        this.on('ready', this.onReady.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Wires the telnet client events to the adapter
     *
     * @param client the telnet client
     */
    private attachClientHandlers(client: DenonTelnetClient): void {
        client.on('connected', () => {
            this.refusedSince = 0;
            this.notConnectedWarned = false;
            this.confirmation.resume();
            void this.setState('info.connection', true, true);
            this.log.info(`[CONNECT] Adapter connected to DENON/Marantz AVR: ${this.avrHost}`);
            if (!this.receiverType) {
                this.log.debug('[CONNECT] Connected --> Check receiver type');
                void this.sendRequests(['SV?', 'SV01?', 'BDSTATUS?', 'MV?']);
            } else {
                this.log.debug('[CONNECT] Connected --> updating states on start');
                void this.updateStates();
            }
            this.schedulePoll();
        });

        client.on('disconnected', () => {
            this.log.debug('[CONNECT] Connection to AVR closed');
            this.stopPoll();
            void this.setState('info.connection', false, true);
        });

        client.on('connectError', (code, message, repeated) => {
            void this.setState('info.connection', false, true);
            // The same error is only logged once as warning, repetitions go to debug (issues #149, #240)
            const level = repeated ? 'debug' : 'warn';
            switch (code) {
                case 'ECONNREFUSED': {
                    // A booting AVR (e.g. after a power loss) refuses connections for a few seconds.
                    // Only a refusal lasting longer than REFUSED_WARN_AFTER_MS hints at another telnet client.
                    const now = Date.now();
                    if (!this.refusedSince) {
                        this.refusedSince = now;
                        this.log.info('Connection refused, the AVR is probably not ready yet (booting). Retrying...');
                    } else if (now - this.refusedSince >= REFUSED_WARN_AFTER_MS && this.refusedSince > 0) {
                        this.log.warn(
                            'Connection still refused. The AVR only accepts ONE telnet connection, make sure no other ' +
                                'app (Home Assistant, Denon/Marantz app, other adapter) is connected to port 23. ' +
                                'After a network outage the AVR may still hold the old connection: ' +
                                'if it stays refused, unplug the AVR for a few seconds',
                        );
                        // warn only once per refusal period
                        this.refusedSince = -1;
                    } else {
                        this.log.debug('Connection refused, retrying');
                    }
                    break;
                }
                case 'EHOSTUNREACH':
                case 'ENETUNREACH':
                    this.log[level]('AVR unreachable, check the network config of your AVR');
                    break;
                case 'ETIMEDOUT':
                    this.log[level](
                        'Connection timed out. If the AVR is in standby, set "Network Control" (IP Control) to "Always On"',
                    );
                    break;
                case 'ECONNRESET':
                    this.log[level]('Connection reset by AVR');
                    break;
                default:
                    this.log[level](`Connection error (${code}): ${message}`);
            }
        });

        client.on('line', line => {
            this.log.debug(`[DATA] <== Incoming data: ${line}`);
            // keep the order of incoming lines, a failing handler must not break the chain
            this.lineChain = this.lineChain
                .then(() => this.handleResponse(line))
                .catch((e: unknown) => this.log.warn(`Could not handle "${line}": ${(e as Error).message}`));
        });
    }

    /**
     * Runs a function in line with the processing of received lines
     *
     * @param fn function
     */
    private enqueue(fn: () => Promise<void>): Promise<void> {
        this.lineChain = this.lineChain
            .then(fn)
            .catch((e: unknown) => this.log.warn(`Could not write back a value: ${(e as Error).message}`));
        return this.lineChain;
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback callback which has to be called
     */
    private onUnload(callback: () => void): void {
        try {
            this.unloading = true;
            this.stopPoll();
            if (this.nameListTimer) {
                this.clearTimeout(this.nameListTimer);
            }
            this.confirmation.stop();
            this.inputPowerOn.stop();
            for (const stopScan of this.runningScans) {
                stopScan();
            }
            this.log.info('[END] Stopping Denon AVR adapter...');
            this.telnet?.stop();
            void this.setState('info.connection', false, true);
            callback();
        } catch {
            callback();
        }
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {
        await this.setState('info.connection', false, true);
        const host = (this.config.ip ?? '').trim();
        if (!host) {
            this.log.warn('No IP address/hostname set, please configure the adapter');
            return;
        }

        this.log.info('[START] Starting DENON/Marantz AVR adapter');
        this.avrHost = host;
        this.pollInterval = Math.max(1_000, Number(this.config.pollInterval) || 7_000);
        const requestInterval = Math.max(50, Number(this.config.requestInterval) || 100);

        await this.migrateObjectTree();
        const pattern = await this.getStateAsync(EXPERT_PATTERN);
        this.updateExpertRegex(pattern?.ack ? pattern.val : null);
        // Values of the last run, needed if a command is rejected before the receiver reported the value again
        for (const [id, state] of Object.entries(await this.getStatesAsync('*'))) {
            if (state?.ack && state.val !== null) {
                this.confirmation.remember(id.substring(this.namespace.length + 1), state.val);
            }
        }
        if (this.unloading) {
            return;
        }
        this.subscribeStates('*');

        this.telnet = new DenonTelnetClient({
            host,
            port: Number(this.config.telnetPort) || 23,
            minCommandInterval: requestInterval,
            log: this.log,
            timers: {
                setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                clearTimeout: handle => this.clearTimeout(handle as ioBroker.Timeout),
                setInterval: (cb, ms) => this.setInterval(cb, ms),
                clearInterval: handle => this.clearInterval(handle as ioBroker.Interval),
            },
        });
        if (this.config.useHttpInfo !== false) {
            await this.identifyDevice(host);
        }
        // The instance can be stopped while the HTTP requests are running. In compact mode the process goes on, and the
        // receiver accepts only one connection.
        if (this.unloading) {
            return;
        }
        this.attachClientHandlers(this.telnet);
        this.telnet.start();
    }

    /**
     * Removes the object tree of versions before 2.0.0-alpha.8 once. All ids were renamed in 2.0, the new
     * objects are created as soon as the AVR answers.
     *
     * Detection by the old channel "zoneMain" or "settings", both do not exist in the new tree.
     */
    private async migrateObjectTree(): Promise<void> {
        const zoneMain = await this.getObjectAsync('zoneMain');
        const settings = await this.getObjectAsync('settings');
        if (!zoneMain && !settings) {
            return;
        }
        this.log.info('[MIGRATION] Removing the object tree of version 1.x, all states get new ids (see README)');
        for (const id of OLD_TREE) {
            try {
                await this.delObjectAsync(id, { recursive: true });
            } catch (e) {
                this.log.debug(`[MIGRATION] Could not delete ${id}: ${(e as Error).message}`);
            }
        }
        for (const id of OLD_STATES) {
            try {
                await this.delObjectAsync(id);
            } catch {
                // not present
            }
        }
    }

    /**
     * Compiles and caches the expert reading pattern
     *
     * @param val pattern state value
     */
    private updateExpertRegex(val: ioBroker.StateValue | undefined): void {
        if (typeof val !== 'string' || !val) {
            this.expertRegex = null;
            return;
        }
        try {
            this.expertRegex = new RegExp(val);
        } catch {
            this.expertRegex = null;
        }
    }

    /**
     * Removes queries for zones the AVR does not have and for the quick select flavor of the other brand
     *
     * @param cmds queries
     */
    private filterQueries(cmds: readonly string[]): string[] {
        const zones = this.deviceInfo?.zones;
        const flavor = this.quickSelectPrefix;
        return cmds.filter(cmd => {
            const zone = /^Z(\d)/.exec(cmd);
            if (zone && zones !== undefined && parseInt(zone[1], 10) > zones) {
                return false;
            }
            if (flavor === 'QUICK' && cmd.includes('SMART')) {
                return false;
            }
            if (flavor === 'SMART' && cmd.includes('QUICK')) {
                return false;
            }
            return true;
        });
    }

    /**
     * Returns the commands of the initial update
     */
    private getUpdateCommands(): string[] {
        if (this.receiverType === 'US') {
            return [...this.usUpdateCommands];
        }
        return this.filterQueries([
            ...CORE_QUERIES,
            ...SETTING_QUERIES,
            ...NAME_QUERIES,
            ...SIGNAL_INFO_QUERIES,
            FIRMWARE_QUERY,
        ]);
    }

    /**
     * Identifies brand, model and zone count via HTTP (Deviceinfo.xml). Failures are not critical.
     *
     * @param host AVR address
     */
    private async identifyDevice(host: string): Promise<void> {
        const info = await fetchDeviceInfo(host);
        if (!info) {
            this.log.info('[HTTP] Deviceinfo.xml not available, using telnet detection only');
            return;
        }
        this.deviceInfo = info;
        this.log.info(
            `[HTTP] Identified ${info.brand} ${info.model} (zones: ${info.zones ?? '?'}, API ${info.commApiVersion ?? '?'}, port ${info.port})`,
        );
        if (info.brand === 'Denon') {
            this.rememberQuickSelectFlavor('QUICK');
        } else if (info.brand === 'Marantz') {
            this.rememberQuickSelectFlavor('SMART');
        }
        for (const [id, obj] of Object.entries(DEVICE_INFO_STATES)) {
            await this.ensureObject(id, obj);
        }
        await this.setState('info.model', info.model, true);
        await this.setState('info.brand', info.brand, true);
        if (info.zones !== undefined) {
            await this.setState('info.zones', info.zones, true);
        }
    }

    /**
     * Creates or updates an object once per adapter run, incl. the channels above it
     *
     * @param id object id
     * @param obj object definition
     */
    private async ensureObject(id: string, obj: ioBroker.SettableObject): Promise<void> {
        if (this.ensuredObjects.has(id)) {
            return;
        }
        const parts = id.split('.');
        for (let i = 1; i < parts.length; i++) {
            const channel = parts.slice(0, i).join('.');
            const name = CHANNELS[channel];
            if (name && !this.ensuredObjects.has(channel)) {
                await this.extendObject(
                    channel,
                    { type: 'channel', common: { name: tr(name) }, native: {} },
                    { preserve: { common: ['name'] } },
                );
                this.ensuredObjects.add(channel);
            }
        }
        // Names are only written when the object is created, existing ones stay as they are
        const name = typeof obj.common?.name === 'string' ? tr(obj.common.name) : obj.common?.name;
        await this.extendObject(id, { ...obj, common: { ...obj.common, name } } as ioBroker.SettableObject, {
            preserve: { common: ['name'] },
        });
        this.ensuredObjects.add(id);
    }

    /**
     * Creates the state of a datapoint and the states which belong to it (buttons, dB value)
     *
     * @param dp datapoint
     */
    private async ensureDatapoint(dp: Datapoint): Promise<void> {
        if (this.ensuredObjects.has(dp.id)) {
            return;
        }
        await this.ensureObject(dp.id, datapointObject(dp));
        for (const dep of DEPENDENT_DATAPOINTS.get(dp.id) ?? []) {
            await this.ensureObject(dep.id, datapointObject(dep));
        }
        if (
            /\.(input|quickSelect)$/.test(dp.id) &&
            (this.inputNames.size || this.inputUsage.size || this.quickNames.size)
        ) {
            this.scheduleNameLists();
        }
    }

    /**
     * Returns the commands for one poll cycle, only for zones which exist and the matching quick select flavor
     */
    private getPollCommands(): string[] {
        if (this.receiverType === 'US') {
            return ['PR00TR?'];
        }
        const cmds = ['SLP?', 'BDSTATUS?'];
        if (this.displaySupported) {
            cmds.push('NSE');
        }
        if (this.signalInfoSupported) {
            cmds.push(...SIGNAL_INFO_QUERIES);
        }
        const quick = this.quickSelectPrefix ? [this.quickSelectPrefix] : (['QUICK', 'SMART'] as const);
        for (const q of quick) {
            cmds.push(`MS${q} ?`);
        }
        for (const zone of this.zonesSeen) {
            cmds.push(`Z${zone}SLP?`);
            for (const q of quick) {
                cmds.push(`Z${zone}${q} ?`);
            }
        }
        return cmds;
    }

    /**
     * Polls states which the AVR does not push and reschedules itself. Also acts as additional keepalive.
     */
    private schedulePoll(): void {
        this.stopPoll();
        if (this.unloading) {
            return;
        }
        this.pollTimer = this.setTimeout(async () => {
            this.pollTimer = undefined;
            if (this.telnet?.connected) {
                // do not stack polls if the queue is still busy (e.g. initial update)
                if (this.telnet.queueLength < 5) {
                    await this.sendRequests(this.getPollCommands());
                }
                this.schedulePoll();
            }
        }, this.pollInterval);
    }

    private stopPoll(): void {
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    /**
     * Listen to messages from frontend
     *
     * @param obj the received message
     */
    private onMessage(obj: ioBroker.Message): void {
        if (!obj || typeof obj !== 'object' || !obj.callback) {
            return;
        }
        if (obj.command !== 'browse') {
            this.sendTo(obj.from, obj.command, { error: `Unknown command "${obj.command}"` }, obj.callback);
            return;
        }
        this.log.info('[DISCOVERY] Searching for Denon/Marantz AVRs via SSDP');
        const stopScan = ssdpScan(
            'M-SEARCH * HTTP/1.1\r\n' +
                'HOST: 239.255.255.250:1900\r\n' +
                'ST: ssdp:all\r\n' +
                'MAN: "ssdp:discover"\r\n' +
                'MX: 3\r\n' +
                '\r\n',
            true,
            4_000,
            (err, result) => {
                this.runningScans.delete(stopScan);
                const devices = (result ?? [])
                    .filter(dev => /^(denon|marantz)$/i.test(dev.manufacturer ?? ''))
                    .map(dev => `${dev.ip} (${dev.name})`);
                if (err) {
                    this.log.warn(`[DISCOVERY] Search failed: ${String(err)}`);
                }
                this.log.info(`[DISCOVERY] Found ${devices.length} device(s)`);
                void this.discoveryText(devices).then(text => this.sendTo(obj.from, obj.command, text, obj.callback));
            },
            {
                setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                clearTimeout: handle => this.clearTimeout(handle as ioBroker.Timeout),
            },
            msg => this.log.debug(`[DISCOVERY] ${msg}`),
        );
        this.runningScans.add(stopScan);
    }

    /**
     * Builds the text shown below the IP field (jsonConfig textSendTo) in the system language.
     *
     * The search result is shown as plain text instead of autocomplete suggestions: the
     * autocompleteSendTo field froze the admin page when nothing was found and could not
     * be saved together with other changes (forum test, admin 8.3.x).
     *
     * @param devices found receivers as "ip (name)"
     */
    private async discoveryText(devices: string[]): Promise<string> {
        let lang = 'en';
        try {
            const sys = await this.getForeignObjectAsync('system.config');
            lang = (sys?.common as { language?: string } | undefined)?.language ?? 'en';
        } catch {
            // keep English
        }
        const t = DISCOVERY_TEXT[lang] ?? DISCOVERY_TEXT.en;
        return devices.length ? `${t.found} ${devices.join(', ')}` : t.none;
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param id full state id
     * @param state new state, null if deleted
     */
    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!id || !state) {
            return;
        }
        const stateId = id.substring(this.namespace.length + 1);
        if (state.ack) {
            // All values reported by the receiver pass here, whichever handler wrote them
            if (state.from === `system.adapter.${this.namespace}`) {
                this.confirmation.remember(stateId, state.val);
            }
            return;
        }
        this.confirmation.cancel(stateId);
        try {
            if (state.val === null) {
                // null is no command
                await this.restoreState(stateId, state.val);
                return;
            }
            await this.handleCommand(stateId, state.val);
            await this.acknowledgeButton(id, state.val);
        } catch (e) {
            this.log.warn(`[COMMAND] Could not process ${stateId}: ${(e as Error).message}`);
            await this.restoreState(stateId, state.val);
        }
    }

    /**
     * Buttons have no feedback from the AVR, so they are acknowledged once the command was queued.
     * Otherwise they stay unacknowledged (shown red in admin) forever.
     *
     * @param fullId full state id
     * @param val written value
     */
    private async acknowledgeButton(fullId: string, val: ioBroker.StateValue): Promise<void> {
        try {
            const obj = await this.getObjectAsync(fullId);
            if (obj?.type === 'state' && /^button(\.|$)/.test(obj.common.role ?? '')) {
                await this.setState(fullId, val, true);
            }
        } catch (e) {
            this.log.debug(`Could not acknowledge ${fullId}: ${(e as Error).message}`);
        }
    }

    /**
     * Shows the last value reported by the receiver again after a command which could not be carried out
     *
     * @param id state id relative to the instance
     * @param val value written by the user
     */
    private async restoreState(id: string, val: ioBroker.StateValue): Promise<void> {
        // States other than the ones of the adapter (e.g. created by a script) are not touched
        if (
            DATAPOINTS_BY_ID.has(id) ||
            states.US_STATE_IDS.has(id) ||
            this.ensuredObjects.has(id) ||
            id === EXPERT_COMMAND ||
            id === EXPERT_PATTERN
        ) {
            await this.confirmation.restore(id, val);
        }
    }

    /**
     * Reports a command which could not be sent, as warning only once per connection loss
     *
     * @param id state id relative to the instance
     */
    private reportNotConnected(id: string): void {
        this.log[this.notConnectedWarned ? 'debug' : 'warn'](
            `[COMMAND] ${id} was not sent because there is no connection to the receiver. Check its power supply and ` +
                'set "Network Control" (IP Control) in its network menu to "Always On"',
        );
        this.notConnectedWarned = true;
    }

    /**
     * Reports a command without any reaction of the receiver, as warning only once per state
     *
     * @param id state id relative to the instance
     */
    private reportNotConfirmed(id: string): void {
        this.log[this.notConfirmedWarned.has(id) ? 'debug' : 'warn'](
            `[COMMAND] The receiver did not react to the command for ${id}, the last known value is shown again. ` +
                'Some settings can only be changed while the zone is switched on or in certain sound modes',
        );
        this.notConfirmedWarned.add(id);
    }

    /**
     * Translates a state change of the user into protocol commands
     *
     * @param id state id relative to the instance
     * @param val written value
     */
    private async handleCommand(id: string, val: ioBroker.StateValue): Promise<void> {
        this.log.debug(`[COMMAND] State Change - ID: ${id}; State: ${String(val)}`);

        if (id === EXPERT_PATTERN) {
            try {
                // check if it's a valid RegExp
                new RegExp(String(val));
                await this.setState(EXPERT_PATTERN, val, true);
                this.updateExpertRegex(val);
            } catch (e) {
                this.log.warn(`[COMMAND] Cannot update expert reading pattern: ${(e as Error).message}`);
                await this.restoreState(id, val);
            }
            return;
        }
        if (id === EXPERT_COMMAND) {
            if (this.telnet?.connected) {
                await this.sendRequest(String(val));
            } else {
                this.reportNotConnected(id);
            }
            // The text is no value of the receiver, so there is nothing to wait for or to restore
            await this.setState(EXPERT_COMMAND, val, true);
            return;
        }

        // Objects of a multi zone amplifier exist from the last run, even if it was not reachable yet in this one
        const isUs = this.receiverType ? this.receiverType === 'US' : states.US_STATE_IDS.has(id);
        const dp = isUs ? undefined : DATAPOINTS_BY_ID.get(id);
        const res = isUs ? await this.formatUsCommand(id, val) : await this.formatAvrCommand(id, dp, val);
        if ('error' in res) {
            this.log.warn(`[COMMAND] ${res.error}`);
            await this.restoreState(id, val);
            return;
        }
        if (!res.commands.length) {
            return;
        }
        const isButton = dp?.kind === 'button';
        if (!this.telnet?.connected) {
            this.reportNotConnected(id);
            if (!isButton) {
                await this.restoreState(id, val);
            }
            return;
        }
        const commands =
            this.config.powerOnWithInput && !isUs ? this.inputPowerOn.prepare(id, res.commands) : res.commands;
        await this.sendRequests(commands, 'high');
        if (isButton) {
            return;
        }
        // answers of multi zone amplifiers start with the same command and channel, e.g. "SV0180" -> "SV01?"
        const queries = dp
            ? readBackQueries(dp, this.quickSelectPrefix)
            : res.commands.map(cmd => `${cmd.substring(0, 4)}?`);
        if (queries.length) {
            const powerOn = commands.some(cmd => isPowerOnCommand(cmd) || cmd === 'PW00ON');
            this.confirmation.watch(id, val, queries, powerOn);
        } else if (this.telnet.connected) {
            // The receiver never reports this value (network presets), so sending it is all that can be confirmed
            await this.setState(id, Number(val), true);
        } else {
            await this.restoreState(id, val);
        }
    }

    /**
     * Builds the commands of an AV receiver
     *
     * @param id state id relative to the instance
     * @param dp datapoint, undefined if the id is unknown
     * @param val written value
     */
    private async formatAvrCommand(
        id: string,
        dp: Datapoint | undefined,
        val: ioBroker.StateValue,
    ): Promise<CommandResult> {
        if (!dp) {
            return { error: `${id} can not be written` };
        }
        let stateMap: Record<string, string> | undefined;
        if (dp.kind === 'enum' || dp.kind === 'quick') {
            const obj = await this.getObjectAsync(id);
            stateMap =
                obj?.common && 'states' in obj.common ? (obj.common.states as Record<string, string>) : undefined;
        }
        return formatCommand(dp, val, stateMap, this.quickSelectPrefix);
    }

    /**
     * Update all states by sending the update queries
     */
    private async updateStates(): Promise<void> {
        await this.sendRequests(this.getUpdateCommands());
    }

    /**
     * Queues several commands
     *
     * @param requests array of requests
     * @param priority 'normal' for bulk updates and polling, 'high' for user actions
     */
    private async sendRequests(requests: string[], priority: CommandPriority = 'normal'): Promise<void> {
        if (!this.telnet || !requests.length) {
            return;
        }
        await this.telnet.sendMany(requests, priority);
    }

    /**
     * Queues a single command. Single commands are user actions, so they get high priority by default.
     *
     * @param req command without CR
     * @param priority command priority
     */
    private async sendRequest(req: string, priority: CommandPriority = 'high'): Promise<void> {
        if (!this.telnet) {
            return;
        }
        await this.telnet.send(String(req), priority);
    }

    /**
     * Stores whether the AVR uses QUICK (Denon) or SMART (Marantz) select commands
     *
     * @param flavor the flavor seen in a response
     */
    private rememberQuickSelectFlavor(flavor: 'QUICK' | 'SMART'): void {
        if (this.quickSelectPrefix !== flavor) {
            this.quickSelectPrefix = flavor;
            this.log.debug(`[INFO] Quick select flavor detected: ${flavor}`);
        }
    }

    /**
     * Handle single response from AVR
     *
     * @param data single data line
     */
    private async handleResponse(data: string): Promise<void> {
        // independent of receiver we handle the expert pattern
        if (this.expertRegex?.test(data)) {
            await this.setState(EXPERT_RESULT, data, true);
        }

        // Detect receiver type --> first poll is SV? and SV00?
        if (!this.receiverType) {
            return this.determineReceiverType(data);
        } else if (this.receiverType === 'US') {
            return this.handleUsResponse(data);
        }

        if (await this.handleSpecialResponse(data)) {
            return;
        }
        const match = matchLine(data);
        if (match) {
            await this.applyMatch(match);
            return;
        }
        if (IGNORED_LINES.test(data)) {
            return;
        }
        this.log.debug(`[INFO] <== Unhandled line ${data}`);
    }

    /**
     * Writes a matched line into its state(s)
     *
     * @param match result of matchLine
     */
    private async applyMatch(match: LineMatch): Promise<void> {
        const { dp, value, raw } = match;
        const zone = /^zone(\d)\./.exec(dp.id);
        if (zone) {
            const nr = parseInt(zone[1], 10);
            if (this.deviceInfo?.zones !== undefined && nr > this.deviceInfo.zones) {
                return;
            }
            this.zonesSeen.add(nr);
        }
        await this.ensureDatapoint(dp);
        if (dp.kind === 'enum') {
            await this.ensureAttrInStates(dp.id, raw);
        }
        if (dp.kind === 'quick') {
            this.rememberQuickSelectFlavor(dp.prefix.endsWith('SMART') ? 'SMART' : 'QUICK');
        }
        await this.setStateChangedAsync(dp.id, value, true);
        if (dp.dbId && typeof value === 'number') {
            await this.setStateChangedAsync(dp.dbId, value - 80, true);
        }
        if (dp.id === 'main.power') {
            if (value === true && this.mainZoneOn === false) {
                // Settings can change in standby (e.g. via the app). Reading them again when the main zone
                // is switched on keeps them current. The state can't be used to detect the transition because a user
                // write sets it to true (ack=false) before the echo arrives.
                // Sending takes several seconds, waiting for it would hold up all following lines of the receiver.
                void this.sendRequests(this.filterQueries(SETTING_QUERIES));
            }
            this.mainZoneOn = value === true;
        }
    }

    /**
     * Handles lines which need more than the generic table: display, presets, signal info, names
     *
     * @param data single protocol line
     * @returns true if the line was handled
     */
    private async handleSpecialResponse(data: string): Promise<boolean> {
        // Display lines of the network/online music GUI
        if (/^NS[EA](\d|$)/.test(data)) {
            const line = protocol.parseDisplayLine(data);
            if (!line) {
                // older models sometimes send a bare "NSE" - ignore it
                return true;
            }
            await this.ensureDisplay();
            await this.setStateChangedAsync(`display.line${line.index}`, line.text, true);
            if (line.attributes !== undefined && line.attributes & protocol.DISPLAY_ATTR_CURSOR) {
                await this.setStateChangedAsync('display.cursorLine', line.index, true);
            }
            return true;
        }

        // Network presets, e.g. "NSH01Radio Bob"
        const preset = /^NSH(\d{2})(.*)$/.exec(data);
        if (preset) {
            await this.ensureDisplay();
            const state = await this.getStateAsync('netAudio.presets');
            let presets: Record<string, string> = {};
            try {
                presets = state?.val ? JSON.parse(String(state.val)) : {};
            } catch {
                presets = {};
            }
            const key = String(parseInt(preset[1], 10));
            const name = preset[2].replace(/\s\s+/g, ' ').trim();
            // The AVR-X2200W answers all 36 slots, empty ones only blow up the JSON
            if (name) {
                presets[key] = name;
            } else {
                delete presets[key];
            }
            await this.setStateChangedAsync('netAudio.presets', JSON.stringify(presets), true);
            return true;
        }

        // Signal information and firmware, e.g. "SSINFAISFSV 48K"
        if (data.startsWith('SSINF')) {
            await this.handleSignalInfo(data);
            return true;
        }

        // Input names, e.g. "SSFUNSAT/CBL CBL/SAT"
        const fun = /^SSFUN(\S+)\s+(.+)$/.exec(data);
        if (fun) {
            this.inputNames.set(fun[1], fun[2].trim());
            this.scheduleNameLists();
            return true;
        }
        // Used inputs, e.g. "SSSODSIRIUSXM DEL"
        const sod = /^SSSOD(\S+)\s+(USE|DEL)$/.exec(data);
        if (sod) {
            this.inputUsage.set(sod[1], sod[2] === 'USE');
            this.scheduleNameLists();
            return true;
        }
        // Quick select names, e.g. "SSQSNZMAQS1 Quick Select 1"
        const qsn = /^SSQSNZMAQS(\d)\s+(.+)$/.exec(data);
        if (qsn) {
            this.quickNames.set(qsn[1], qsn[2].trim());
            this.scheduleNameLists();
            return true;
        }
        if (/^(SSFUN|SSSOD|SSQSN)/.test(data)) {
            // END markers
            return true;
        }
        return false;
    }

    /**
     * Creates the display states, play buttons and network presets once (models with network audio but no HEOS)
     */
    private async ensureDisplay(): Promise<void> {
        if (this.displaySupported) {
            return;
        }
        for (const [id, obj] of Object.entries(displayObjects())) {
            await this.ensureObject(id, obj);
        }
        for (const dep of DEPENDENT_DATAPOINTS.get('display.line0') ?? []) {
            await this.ensureObject(dep.id, datapointObject(dep));
        }
        await this.setStateChangedAsync('main.cover', `http://${this.avrHost}/NetAudio/art.asp-jpg`, true);
        this.displaySupported = true;
        this.log.debug('[INFO] <== Display states created');
    }

    /**
     * Handles SSINF lines (audio signal, sample rate, video resolution, firmware)
     *
     * @param data single protocol line
     */
    private async handleSignalInfo(data: string): Promise<void> {
        const info = protocol.parseSignalInfo(data);
        const signal = info ? SIGNAL_INFO_STATES[info.key] : undefined;
        const firmware = info ? FIRMWARE_STATES[info.key] : undefined;
        if (info && signal) {
            this.signalInfoSupported = true;
            // newer models answer SIGRES with one line per side ("I..." / "O..."), keep the raw code of old models only
            const resolution = info.key === 'SIGRES' ? protocol.parseVideoResolution(info.value) : undefined;
            if (!resolution || (resolution.input !== undefined && resolution.output !== undefined)) {
                await this.ensureObject(signal.id, signal.obj);
                await this.setStateChangedAsync(signal.id, info.value, true);
            }
            if (info.key === 'AISSIG') {
                await this.ensureObject('info.audioSignal', AUDIO_SIGNAL_OBJECT);
                await this.setStateChangedAsync('info.audioSignal', audioSignalText(info.value), true);
            }
            for (const side of ['input', 'output'] as const) {
                const text = resolution?.[side];
                if (text !== undefined) {
                    const target = VIDEO_RESOLUTION_STATES[side];
                    await this.ensureObject(target.id, target.obj);
                    await this.setStateChangedAsync(target.id, text, true);
                }
            }
        } else if (info && firmware) {
            await this.ensureObject(firmware.id, firmware.obj);
            await this.setStateChangedAsync(firmware.id, info.value, true);
        } else {
            this.log.debug(`[INFO] <== Unknown signal info: ${data}`);
        }
    }

    /**
     * Applies the name lists (inputs, quick select) after the last line of a block arrived
     */
    private scheduleNameLists(): void {
        if (this.nameListTimer || this.unloading) {
            return;
        }
        this.nameListTimer = this.setTimeout(() => {
            this.nameListTimer = undefined;
            void this.applyNameLists().catch(e =>
                this.log.warn(`Could not update name lists: ${(e as Error).message}`),
            );
        }, 1_000);
    }

    /**
     * Writes input names (only used inputs) and quick select names into the value lists.
     * The state value stays the protocol code, so scripts keep working when an input is renamed in the AVR menu.
     */
    private async applyNameLists(): Promise<void> {
        for (const ch of ['main', 'zone2', 'zone3']) {
            const id = `${ch}.input`;
            if (!this.ensuredObjects.has(id)) {
                continue;
            }
            const codes = this.inputUsage.size
                ? [...this.inputUsage].filter(([, used]) => used).map(([code]) => code)
                : Object.keys(DEFAULT_INPUTS);
            // Bluetooth is missing in the input list of some models (e.g. AVR-X4300H), but "SIBT" works
            if (this.inputUsage.size && !this.inputUsage.has('BT')) {
                codes.push('BT');
            }
            const list: Record<string, string> = {};
            for (const code of codes) {
                list[code] = this.inputNames.get(code) ?? DEFAULT_INPUTS[code] ?? code;
            }
            if (ch !== 'main') {
                Object.assign(list, ZONE_SOURCE_INPUT);
            }
            await this.replaceStates(id, list, true);
        }
        if (this.quickNames.size) {
            for (const ch of ['main', 'zone2', 'zone3']) {
                const id = `${ch}.quickSelect`;
                if (this.ensuredObjects.has(id)) {
                    await this.replaceStates(id, Object.fromEntries(this.quickNames), false);
                }
            }
        }
    }

    /**
     * Replaces the value list of an object
     *
     * @param id object id
     * @param list new value list
     * @param keepCurrent true = the current value stays in the list (e.g. an input hidden in the AVR menu)
     */
    private async replaceStates(id: string, list: Record<string, string>, keepCurrent: boolean): Promise<void> {
        const obj = await this.getObjectAsync(id);
        if (!obj?.common) {
            return;
        }
        const current = keepCurrent ? await this.getStateAsync(id) : undefined;
        const next = { ...list };
        if (current?.val !== undefined && current.val !== null && !(String(current.val) in next)) {
            next[String(current.val)] = String(current.val);
        }
        const old = 'states' in obj.common ? obj.common.states : undefined;
        if (JSON.stringify(old) === JSON.stringify(next)) {
            return;
        }
        // extendObject merges deep, so removed keys would stay in the list. Clearing with null
        // first and setting the new list afterwards replaces it without setObject() (repochecker S5054, #451).
        await this.extendObject(id, { common: { states: null as unknown as Record<string, string> } });
        await this.extendObject(id, { common: { states: next } });
        for (const key of Object.keys(next)) {
            this.knownStateValues.add(`${id}|${key}`);
        }
        this.log.debug(`[INFO] Updated value list of ${id}`);
    }

    /**
     * Handle single response from AVR
     *
     * @param data single data line
     */
    private async determineReceiverType(data: string): Promise<void> {
        if (/^SV\d+/.test(data)) {
            this.receiverType = 'US';
            await this.createUsStates();
        } else if (data.startsWith('SV') || /^MV\d+/.test(data) || data.startsWith('BDSTATUS')) {
            // BDSTATUS = DENON Ceol Piccolo protocol, handled like an AV receiver
            this.receiverType = 'DE';
        } else {
            // remote command received before response to SV (receiverCheck)
            return;
        }
        this.log.debug(`[UPDATE] Receiver type ${this.receiverType}, updating states`);
        this.confirmation.resume();
        return void this.updateStates();
    }

    /**
     * Creates the objects of a POA multi zone amplifier
     */
    private async createUsStates(): Promise<void> {
        try {
            for (const id of ['system.power', 'display.brightness']) {
                await this.ensureDatapoint(DATAPOINTS_BY_ID.get(id)!);
            }
            for (const obj of states.usCommands) {
                await this.ensureObject(obj._id, { type: obj.type, common: obj.common, native: obj.native });
            }
            for (let i = 1; i <= 6; i++) {
                const zoneNumber = i * 2;
                await this.extendObject(
                    `zone${zoneNumber}`,
                    { type: 'channel', common: { name: tr(`Zone ${zoneNumber}`) }, native: {} },
                    { preserve: { common: ['name'] } },
                );
                for (const obj of states.usCommandsZone) {
                    await this.ensureObject(`zone${zoneNumber}.${obj._id}`, {
                        type: obj.type,
                        common: obj.common,
                        native: obj.native,
                    });
                }
            }
            this.log.debug('[INFO] US states created');
        } catch (e) {
            this.log.error(`Could not create US states: ${(e as Error).message}`);
        }
    }

    /**
     * Ensures that the val is part of the state list of given object id. Unknown values reported by the AVR
     * (e.g. surround modes of newer firmwares, renamed inputs) are added as key and label.
     *
     * @param id - object id
     * @param val - attribute which will be added to the object if not present
     */
    private async ensureAttrInStates(id: string, val: string): Promise<void> {
        const cacheKey = `${id}|${val}`;
        if (this.knownStateValues.has(cacheKey)) {
            return;
        }
        try {
            const obj = await this.getObjectAsync(id);
            if (obj?.common && 'states' in obj.common && helper.isObject(obj.common.states)) {
                const map = obj.common.states as Record<string, string>;
                if (!Object.prototype.hasOwnProperty.call(map, val)) {
                    // extendObject merges the new key into the existing value list
                    await this.extendObject(id, { common: { states: { [val]: val } } });
                    this.log.info(`[INFO] Added ${val} to ${id}`);
                }
                this.knownStateValues.add(cacheKey);
            }
        } catch (e) {
            this.log.error(`Could not ensure attribute ${val} to be in ${id}: ${(e as Error).message}`);
        }
    }

    /**
     * Handles a line of a POA multi zone amplifier
     *
     * @param data single protocol line
     */
    private async handleUsResponse(data: string): Promise<void> {
        this.log.debug(`[INFO] US command to handle is ${data}`);

        if (data.startsWith('SD00')) {
            // Handle display brightness
            const obj = (await this.getObjectAsync('display.brightness'))!;
            const bright = data.substring(4);
            for (const j of Object.keys(obj.common.states)) {
                // Check if command contains one of the possible brightness states
                if (helper.decodeState(obj.common.states, j).toLowerCase().includes(bright.toLowerCase())) {
                    await this.setState('display.brightness', obj.common.states[j], true);
                }
            }
            return;
        } else if (!data.startsWith('ST00') && /ST\d\d.+/g.test(data)) {
            const zoneNumber = parseInt(data.slice(2, 4));
            const command = data.substring(4);
            if (command === 'CONT') {
                await this.setState(`zone${zoneNumber}.zoneTurnOnModeChange`, 'Constant', true);
            } else if (command === 'TRIG') {
                await this.setState(`zone${zoneNumber}.zoneTurnOnModeChange`, 'Trigger in', true);
            } else if (command === 'ASIG') {
                await this.setState(`zone${zoneNumber}.zoneTurnOnModeChange`, 'Audio signal', true);
            } else if (command === 'OFF') {
                await this.setState(`zone${zoneNumber}.zoneTurnOnModeChange`, 'Off', true);
            }
            return;
        } else if (/SV[0-9]+/g.test(data)) {
            const zoneNumber =
                parseInt(data.slice(2, 4)) % 2 ? parseInt(data.slice(2, 4)) + 1 : parseInt(data.slice(2, 4));
            const volume = parseFloat(`${data.slice(4, 6)}.${data.slice(6, 7)}`);
            const state = await this.getStateAsync(`zone${zoneNumber}.operationMode`);
            if (state?.val?.toString() === '0' || state?.val === 'NORMAL') {
                const speaker = parseInt(data.slice(2, 4)) === zoneNumber ? 'speakerTwo' : 'speakerOne';
                await this.setState(`zone${zoneNumber}.${speaker}Volume`, volume, true);
            } else {
                await this.setState(`zone${zoneNumber}.speakerOneVolume`, volume, true);
                await this.setState(`zone${zoneNumber}.speakerTwoVolume`, volume, true);
            }
            return;
        } else if (/SO\d\d.+/g.test(data)) {
            const zoneNumber = parseInt(data.slice(2, 4));
            const command = data.substring(4);
            if (command === 'NOR') {
                await this.setState(`zone${zoneNumber}.operationMode`, 'NORMAL', true);
            } else if (command === 'BRI') {
                await this.setState(`zone${zoneNumber}.operationMode`, 'BRIDGED', true);
            }
            return;
        } else if (/SF\d\d.+/g.test(data)) {
            const zoneNumber =
                parseInt(data.slice(2, 4)) % 2 ? parseInt(data.slice(2, 4)) + 1 : parseInt(data.slice(2, 4));
            const command = data.substring(4);
            const state = await this.getStateAsync(`zone${zoneNumber}.operationMode`);
            if (state?.val?.toString() === '0' || state?.val === 'NORMAL') {
                const speaker = parseInt(data.slice(2, 4)) === zoneNumber ? 'SpeakerTwo' : 'SpeakerOne';
                if (command === 'OFF') {
                    await this.setState(`zone${zoneNumber}.lowCutFilter${speaker}`, false, true);
                } else if (command === 'ON') {
                    await this.setState(`zone${zoneNumber}.lowCutFilter${speaker}`, true, true);
                }
            } else {
                if (command === 'ON') {
                    await this.setState(`zone${zoneNumber}.lowCutFilterSpeakerOne`, true, true);
                    await this.setState(`zone${zoneNumber}.lowCutFilterSpeakerTwo`, true, true);
                } else if (command === 'OFF') {
                    await this.setState(`zone${zoneNumber}.lowCutFilterSpeakerOne`, false, true);
                    await this.setState(`zone${zoneNumber}.lowCutFilterSpeakerTwo`, false, true);
                }
            }
            return;
        } else if (/SI\d\d.+/g.test(data)) {
            const zoneNumber =
                parseInt(data.slice(2, 4)) % 2 ? parseInt(data.slice(2, 4)) + 1 : parseInt(data.slice(2, 4));
            const command = data.substring(4);
            const state = await this.getStateAsync(`zone${zoneNumber}.operationMode`);
            if (state?.val === '0' || state?.val === 'NORMAL') {
                const speaker = parseInt(data.slice(2, 4)) === zoneNumber ? 'Two' : 'One';

                const obj = (await this.getObjectAsync(`zone${zoneNumber}.selectInputOne`))!;
                for (const j of Object.keys(obj.common.states)) {
                    // Check if command contains one of the possible brightness states
                    if (
                        helper
                            .decodeState(obj.common.states, j)
                            .replace(' ', '')
                            .toLowerCase()
                            .includes(command.toLowerCase())
                    ) {
                        await this.setState(`zone${zoneNumber}.selectInput${speaker}`, obj.common.states[j], true);
                    }
                }
            } else {
                const obj = (await this.getObjectAsync(`zone${zoneNumber}.selectInputOne`))!;
                for (const j of Object.keys(obj.common.states)) {
                    // Check if command contains one of the possible brightness states
                    if (
                        helper
                            .decodeState(obj.common.states, j)
                            .replace(' ', '')
                            .toLowerCase()
                            .includes(command.toLowerCase())
                    ) {
                        await this.setState(`zone${zoneNumber}.selectInputOne`, obj.common.states[j], true);
                        await this.setState(`zone${zoneNumber}.selectInputTwo`, obj.common.states[j], true);
                    }
                }
            }
            return;
        } else if (/TI\d\d.+/g.test(data)) {
            const zoneNumber = parseInt(data.slice(2, 4));
            const command = data.substring(4);
            if (command === 'YES') {
                await this.setState(`zone${zoneNumber}.triggerInput`, true, true);
            } else if (command === 'NO') {
                await this.setState(`zone${zoneNumber}.triggerInput`, false, true);
            }
            return;
        } else if (/AI\d\d.+/g.test(data)) {
            const zoneNumber = parseInt(data.slice(2, 4));
            const command = data.substring(4);
            if (command === 'YES') {
                await this.setState(`zone${zoneNumber}.audioSignalInput`, true, true);
            } else if (command === 'NO') {
                await this.setState(`zone${zoneNumber}.audioSignalInput`, false, true);
            }
            return;
        }

        switch (data) {
            // the protocol lists the answers without the channel "00"
            case 'PW00ON':
            case 'PWON':
                await this.setState('system.power', true, true);
                break;
            case 'PW00STANDBY':
            case 'PWSTANDBY':
                await this.setState('system.power', false, true);
                break;
            case 'TI00YES':
                await this.setState('system.masterTriggerInput', true, true);
                break;
            case 'TI00NO':
                await this.setState('system.masterTriggerInput', false, true);
                break;
            case 'ST00PBTN':
                await this.setState('system.powerConfigurationChange', 'Power Button', true);
                break;
            case 'ST00TRIG':
                await this.setState('system.powerConfigurationChange', 'Master Trigger', true);
                break;
            case 'ST00ONLI':
                await this.setState('system.powerConfigurationChange', 'On Line', true);
                break;
            default:
                this.log.debug(`[INFO] <== Unhandled US command ${data}`);
        }
    }

    /**
     * Builds the command of a POA multi zone amplifier
     *
     * @param id state id relative to the instance
     * @param stateVal written value
     */
    private async formatUsCommand(id: string, stateVal: ioBroker.StateValue): Promise<CommandResult> {
        const stateId = id;
        let zoneNumber = '';
        if (id.startsWith('zone')) {
            zoneNumber = id.split('.').shift()!.substring(4);
            zoneNumber = parseInt(zoneNumber) < 10 ? `0${zoneNumber}` : zoneNumber;
            id = id.split('.').pop()!;
        }
        const invalid = { error: `"${String(stateVal)}" is not a valid value for ${stateId}` };

        switch (id) {
            case 'system.power':
                return { commands: [stateVal === true ? 'PW00ON' : 'PW00STANDBY'] };
            case 'display.brightness': {
                const obj = await this.getObjectAsync('display.brightness');
                const label = helper.decodeState(obj!.common.states, String(stateVal));
                return label ? { commands: [`SD00${label.toUpperCase().slice(0, 3)}`] } : invalid;
            }
            case 'system.powerConfigurationChange': {
                const code = states.usCode(id, stateVal);
                return code ? { commands: [`ST00${code}`] } : invalid;
            }
            case 'system.masterTriggerInput':
                return { commands: [stateVal ? 'TI00YES' : 'TI00NO'] };
            case 'audioSignalInput':
                return { commands: [`AI${zoneNumber}${stateVal ? 'YES' : 'NO'}`] };
            case 'lowCutFilterSpeakerOne':
                return { commands: [`SF${await this.speakerOneChannel(zoneNumber)}${stateVal ? 'ON' : 'OFF'}`] };
            case 'lowCutFilterSpeakerTwo':
                return { commands: [`SF${zoneNumber}${stateVal ? 'ON' : 'OFF'}`] };
            case 'operationMode': {
                // Bridging the wrong speakers can damage them, so unknown values are rejected. "true" always was BRIDGED.
                const code = stateVal === true ? 'BRI' : states.usCode(id, stateVal);
                return code ? { commands: [`SO${zoneNumber}${code}`] } : invalid;
            }
            case 'selectInputOne':
            case 'selectInputTwo': {
                const code = states.usCode(id, stateVal);
                if (!code) {
                    return invalid;
                }
                const channel = id === 'selectInputOne' ? await this.speakerOneChannel(zoneNumber) : zoneNumber;
                return { commands: [`SI${channel}${code}`] };
            }
            case 'speakerOneVolume':
                return {
                    commands: [
                        `SV${await this.speakerOneChannel(zoneNumber)}${protocol.formatVolume(Number(stateVal))}`,
                    ],
                };
            case 'speakerTwoVolume':
                return { commands: [`SV${zoneNumber}${protocol.formatVolume(Number(stateVal))}`] };
            case 'triggerInput':
                return { commands: [`TI${zoneNumber}${stateVal ? 'YES' : 'NO'}`] };
            case 'zoneTurnOnModeChange': {
                const code = states.usCode(id, stateVal);
                return code ? { commands: [`ST${zoneNumber}${code}`] } : invalid;
            }
            default:
                return { error: `${stateId} can not be written` };
        }
    }

    /**
     * Channel of speaker one. In normal mode it is the odd channel below the zone number, a bridged zone only has one.
     *
     * @param zoneNumber two digit zone number, e.g. "02"
     */
    private async speakerOneChannel(zoneNumber: string): Promise<string> {
        const zone = parseInt(zoneNumber);
        const state = await this.getStateAsync(`zone${zone}.operationMode`);
        if (state?.val?.toString() === '0' || state?.val === 'NORMAL') {
            return String(zone % 2 ? zone : zone - 1).padStart(2, '0');
        }
        return zoneNumber;
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Denon(options);
} else {
    // otherwise start the instance directly
    (() => new Denon())();
}
