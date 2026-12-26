/**
 * Makes sure that every command of the user is confirmed (ack = true).
 *
 * Normally the receiver reports the new value by itself and nothing has to be done here. It stays silent if it
 * ignores a command (e.g. in standby) and also if a channel level is set to the value it already has. Then the value
 * is read back, and only if this stays unanswered too, the last value reported by the receiver is shown again.
 * No ioBroker dependencies, so the logic is unit testable.
 */

/** The protocol allows the receiver 5 s to report a change, only after that the value is read back */
export const CONFIRM_AFTER_MS = 6_000;
/** While switching on, receivers answer queries with old values and process commands late */
export const CONFIRM_AFTER_POWER_ON_MS = 15_000;
/** The answer to a query arrives within 200 ms, the rest is reserve for a busy connection */
export const ANSWER_WITHIN_MS = 3_000;

/** Part of a state which matters here */
export interface CommandState {
    /** Value */
    val: ioBroker.StateValue;
    /** false = written by the user and not confirmed yet */
    ack: boolean;
}

/** Functions of the adapter the class needs */
export interface CommandConfirmationHost {
    /** Reads a state (id relative to the instance) */
    getState: (id: string) => Promise<CommandState | null | undefined>;
    /** Writes a state with ack = true (id relative to the instance) */
    setConfirmed: (id: string, val: ioBroker.StateValue) => Promise<void>;
    /** Sends queries, resolves when they were sent */
    sendQueries: (queries: string[]) => Promise<void>;
    /** Runs a function in line with the processing of received lines */
    enqueue: (fn: () => Promise<void>) => Promise<void>;
    /** True while connected to the receiver and its answers are evaluated, call resume() when this becomes true */
    isConnected: () => boolean;
    /** Is called when the last known value was written back because the receiver did not answer */
    onNotConfirmed: (id: string) => void;
    /** adapter.setTimeout */
    setTimeout: (cb: () => void, ms: number) => unknown;
    /** adapter.clearTimeout */
    clearTimeout: (handle: unknown) => void;
}

/** Sent command which was not confirmed yet */
interface PendingCommand {
    id: string;
    /** Value written by the user */
    val: ioBroker.StateValue;
    /** Queries which make the receiver report the current value */
    queries: string[];
    timer?: unknown;
}

/** Confirms commands the receiver did not confirm by itself */
export class CommandConfirmation {
    /** Last value reported by the receiver, key = state id */
    private readonly reported = new Map<string, ioBroker.StateValue>();
    private readonly pending = new Map<string, PendingCommand>();
    /** Until then the receiver is busy with switching on */
    private poweringOnUntil = 0;
    private stopped = false;

    /**
     * @param host functions of the adapter
     */
    public constructor(private readonly host: CommandConfirmationHost) {}

    /**
     * Remembers a value reported by the receiver. It also ends the wait for a confirmation.
     *
     * @param id state id
     * @param val reported value
     */
    public remember(id: string, val: ioBroker.StateValue): void {
        this.reported.set(id, val);
        this.cancel(id);
    }

    /**
     * Returns the last value reported by the receiver, undefined if there is none yet
     *
     * @param id state id
     */
    public lastReported(id: string): ioBroker.StateValue | undefined {
        return this.reported.get(id);
    }

    /**
     * Has to be called for every new command, so that the check of an older one does not interfere
     *
     * @param id state id
     */
    public cancel(id: string): void {
        const entry = this.pending.get(id);
        if (entry) {
            this.clearTimer(entry);
            this.pending.delete(id);
        }
    }

    /**
     * Checks later if a sent command was confirmed
     *
     * @param id state id
     * @param val value written by the user
     * @param queries queries which make the receiver report the current value
     * @param powerOn true if the command switches on the receiver or a zone
     */
    public watch(id: string, val: ioBroker.StateValue, queries: string[], powerOn = false): void {
        this.cancel(id);
        const entry: PendingCommand = { id, val, queries };
        this.pending.set(id, entry);
        if (powerOn) {
            this.poweringOnUntil = Date.now() + CONFIRM_AFTER_POWER_ON_MS;
            // commands sent shortly before have to wait longer too
            this.resume();
        } else {
            this.schedule(entry, false);
        }
    }

    /**
     * Writes back the last value reported by the receiver, unless the state was changed in the meantime
     *
     * @param id state id
     * @param val rejected value written by the user
     * @returns true if the value was written back
     */
    public restore(id: string, val: ioBroker.StateValue): Promise<boolean> {
        return this.writeBack(id, val, () => !this.stopped);
    }

    /** Continues the checks which were interrupted by a connection loss */
    public resume(): void {
        for (const entry of this.pending.values()) {
            this.schedule(entry, false);
        }
    }

    /** Ends all checks, called on unload */
    public stop(): void {
        this.stopped = true;
        for (const id of [...this.pending.keys()]) {
            this.cancel(id);
        }
    }

    private async writeBack(id: string, val: ioBroker.StateValue, stillWanted: () => boolean): Promise<boolean> {
        let restored = false;
        // In line with the received lines: a value the receiver reports right now is either already written
        // and stays, or it is written afterwards
        await this.host.enqueue(async () => {
            const state = stillWanted() ? await this.host.getState(id) : undefined;
            if (state && !state.ack && state.val === val && stillWanted()) {
                await this.host.setConfirmed(id, this.reported.get(id) ?? null);
                restored = true;
            }
        });
        return restored;
    }

    private clearTimer(entry: PendingCommand): void {
        if (entry.timer) {
            this.host.clearTimeout(entry.timer);
            entry.timer = undefined;
        }
    }

    private schedule(entry: PendingCommand, asked: boolean): void {
        this.clearTimer(entry);
        if (this.stopped) {
            return;
        }
        // limited, the clock of the host can be set back in the meantime
        const poweringOn = Math.min(this.poweringOnUntil - Date.now(), CONFIRM_AFTER_POWER_ON_MS);
        const delay = asked ? ANSWER_WITHIN_MS : Math.max(CONFIRM_AFTER_MS, poweringOn);
        entry.timer = this.host.setTimeout(() => {
            entry.timer = undefined;
            void this.check(entry, asked).catch(() => this.dropEntry(entry));
        }, delay);
    }

    /**
     * True if the command was neither replaced by a newer one nor confirmed
     *
     * @param entry pending command
     */
    private isCurrent(entry: PendingCommand): boolean {
        return !this.stopped && this.pending.get(entry.id) === entry;
    }

    private dropEntry(entry: PendingCommand): void {
        if (this.pending.get(entry.id) === entry) {
            this.cancel(entry.id);
        }
    }

    private async check(entry: PendingCommand, asked: boolean): Promise<void> {
        if (!this.host.isConnected()) {
            // unknown if the receiver got the command, resume() continues after the reconnect
            return;
        }
        if (asked) {
            const restored = await this.writeBack(entry.id, entry.val, () => this.isCurrent(entry));
            this.dropEntry(entry);
            if (restored) {
                this.host.onNotConfirmed(entry.id);
            }
            return;
        }
        const state = await this.host.getState(entry.id);
        if (!state || state.ack || state.val !== entry.val) {
            this.dropEntry(entry);
            return;
        }
        if (!this.isCurrent(entry)) {
            return;
        }
        await this.host.sendQueries(entry.queries);
        // the queries are lost if the connection was closed in the meantime
        if (this.isCurrent(entry) && this.host.isConnected()) {
            this.schedule(entry, true);
        }
    }
}
