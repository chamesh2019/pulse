export interface SpeakingTrackerOptions {
    /** Minimum RMS amplitude (0..1) considered active speech. */
    threshold?: number;
    /** Duration (ms) to hold speaking state after RMS drops below threshold. */
    hangoverMs?: number;
}

export const DEFAULT_SPEAKING_RMS_THRESHOLD = 0.012;
export const DEFAULT_SPEAKING_HANGOVER_MS = 380;

/**
 * Maps raw Float32 RMS (0..1) to a perceptually balanced meter level in [0, 1].
 */
export function rmsToMeterLevel(rms: number): number {
    if (!Number.isFinite(rms) || rms <= 0.001) return 0;
    return Math.max(0, Math.min(1, Math.pow(rms * 7.5, 0.72)));
}

/**
 * Tracks active speaking states for local and remote peers with smooth hangover
 * decay and change-only notifications so React state updates stay minimal.
 */
export class SpeakingTracker {
    private readonly threshold: number;
    private readonly hangoverMs: number;
    private readonly lastActiveAt = new Map<string, number>();
    private readonly activeIds = new Set<string>();

    constructor(options?: SpeakingTrackerOptions) {
        this.threshold = options?.threshold ?? DEFAULT_SPEAKING_RMS_THRESHOLD;
        this.hangoverMs = options?.hangoverMs ?? DEFAULT_SPEAKING_HANGOVER_MS;
    }

    /**
     * Reports a frame RMS measurement for `userId` at `nowMs`.
     * Returns true if the set of actively speaking users changed.
     */
    reportLevel(userId: string, rms: number, nowMs: number): boolean {
        if (!userId) return false;

        if (rms >= this.threshold) {
            this.lastActiveAt.set(userId, nowMs);
            if (!this.activeIds.has(userId)) {
                this.activeIds.add(userId);
                return true;
            }
            return false;
        }

        const lastActive = this.lastActiveAt.get(userId);
        if (lastActive !== undefined && nowMs - lastActive > this.hangoverMs) {
            this.lastActiveAt.delete(userId);
            return this.activeIds.delete(userId);
        }

        return false;
    }

    /**
     * Expires users whose speaking hangover window elapsed.
     * Returns true if the set of actively speaking users changed.
     */
    pruneExpired(nowMs: number): boolean {
        let changed = false;
        for (const [userId, lastActive] of this.lastActiveAt.entries()) {
            if (nowMs - lastActive > this.hangoverMs) {
                this.lastActiveAt.delete(userId);
                if (this.activeIds.delete(userId)) {
                    changed = true;
                }
            }
        }
        return changed;
    }

    clearUser(userId: string): boolean {
        this.lastActiveAt.delete(userId);
        return this.activeIds.delete(userId);
    }

    retainUsers(allowedIds: ReadonlySet<string>): boolean {
        let changed = false;
        for (const userId of Array.from(this.activeIds)) {
            if (!allowedIds.has(userId)) {
                this.activeIds.delete(userId);
                this.lastActiveAt.delete(userId);
                changed = true;
            }
        }
        for (const userId of Array.from(this.lastActiveAt.keys())) {
            if (!allowedIds.has(userId)) {
                this.lastActiveAt.delete(userId);
            }
        }
        return changed;
    }

    getSpeakingIds(): Set<string> {
        return new Set(this.activeIds);
    }

    get size(): number {
        return this.activeIds.size;
    }
}
