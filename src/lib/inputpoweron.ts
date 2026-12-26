/**
 * Option "Switch on when an input is selected": receivers ignore the selection of an input in standby (except for the
 * network input of HEOS models), so the zone is switched on first.
 *
 * While starting, a receiver may still miss the input and report the previous one. Therefore the result is checked and
 * the input is sent again if necessary.
 * No ioBroker dependencies, so the logic is unit testable.
 */

/** Time a starting receiver gets to take over the input before it is sent again */
export const CHECK_INPUT_AFTER_MS = 5_000;
/** Number of checks after switching on */
export const MAX_CHECKS = 2;

/** Power on command and prefix of the input command, key = channel */
const ZONES: Readonly<Record<string, { powerOn: string; inputPrefix: string }>> = {
    main: { powerOn: 'ZMON', inputPrefix: 'SI' },
    zone2: { powerOn: 'Z2ON', inputPrefix: 'Z2' },
    zone3: { powerOn: 'Z3ON', inputPrefix: 'Z3' },
};

/** Functions of the adapter the class needs */
export interface InputPowerOnHost {
    /** Last value reported by the receiver (id relative to the instance), undefined if unknown */
    lastReported: (id: string) => ioBroker.StateValue | undefined;
    /** Sends commands */
    send: (commands: string[]) => Promise<void>;
    /** adapter.setTimeout */
    setTimeout: (cb: () => void, ms: number) => unknown;
    /** adapter.clearTimeout */
    clearTimeout: (handle: unknown) => void;
}

/** Switches a zone on when an input is selected while it is off */
export class InputPowerOn {
    /** Running checks, key = channel */
    private readonly timers = new Map<string, unknown>();

    /**
     * @param host functions of the adapter
     */
    public constructor(private readonly host: InputPowerOnHost) {}

    /**
     * Has to be called for every command of the user before it is sent
     *
     * @param id state id
     * @param commands protocol commands of the state
     * @returns the commands to send, with the power on command in front if the zone is off
     */
    public prepare(id: string, commands: string[]): string[] {
        const [channel, name] = id.split('.');
        const zone = ZONES[channel];
        if (!zone || name !== 'input') {
            return commands;
        }
        this.cancel(channel);
        if (!this.isOff(channel)) {
            return commands;
        }
        const previous = this.host.lastReported(id);
        if (!commands.includes(`${zone.inputPrefix}${String(previous)}`)) {
            this.scheduleCheck(channel, commands, previous, MAX_CHECKS);
        }
        return [zone.powerOn, ...commands];
    }

    /** Ends all checks, called on unload */
    public stop(): void {
        for (const channel of [...this.timers.keys()]) {
            this.cancel(channel);
        }
    }

    /**
     * True if the receiver reported the zone or the whole device as switched off
     *
     * @param channel main, zone2 or zone3
     */
    private isOff(channel: string): boolean {
        return this.host.lastReported('system.power') === false || this.host.lastReported(`${channel}.power`) === false;
    }

    private cancel(channel: string): void {
        this.host.clearTimeout(this.timers.get(channel));
        this.timers.delete(channel);
    }

    private scheduleCheck(
        channel: string,
        commands: string[],
        previous: ioBroker.StateValue | undefined,
        checksLeft: number,
    ): void {
        const timer = this.host.setTimeout(() => {
            this.timers.delete(channel);
            // Any other input than the previous one: it was taken over, or somebody selected another one meanwhile
            if (this.host.lastReported(`${channel}.input`) !== previous) {
                return;
            }
            if (checksLeft > 1) {
                this.scheduleCheck(channel, commands, previous, checksLeft - 1);
            }
            // still off: the receiver starts slowly or was switched off again
            if (!this.isOff(channel)) {
                void this.host.send(commands);
            }
        }, CHECK_INPUT_AFTER_MS);
        this.timers.set(channel, timer);
    }
}
