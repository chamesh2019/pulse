import { describe, expect, it } from 'vitest';
import { rmsToMeterLevel, SpeakingTracker } from '@/modules/audio/speakingTracker';

describe('SpeakingTracker', () => {
    it('activates on speech above threshold, suppresses duplicate updates, and expires after hangover', () => {
        const tracker = new SpeakingTracker({ threshold: 0.02, hangoverMs: 300 });

        // Quiet background noise does not trigger speaking
        expect(tracker.reportLevel('u1', 0.005, 100)).toBe(false);
        expect(tracker.getSpeakingIds().size).toBe(0);

        // Loud frame activates u1 and reports change
        expect(tracker.reportLevel('u1', 0.05, 120)).toBe(true);
        expect(tracker.getSpeakingIds().has('u1')).toBe(true);

        // Subsequent active frames do not trigger redundant state updates
        expect(tracker.reportLevel('u1', 0.08, 140)).toBe(false);

        // Still active within hangover window
        expect(tracker.reportLevel('u1', 0.001, 400)).toBe(false);
        expect(tracker.getSpeakingIds().has('u1')).toBe(true);

        // Expires once hangover window elapses
        expect(tracker.pruneExpired(441)).toBe(true);
        expect(tracker.getSpeakingIds().has('u1')).toBe(false);
        expect(tracker.pruneExpired(600)).toBe(false);
    });

    it('supports clearUser and retainUsers cleanly', () => {
        const tracker = new SpeakingTracker({ threshold: 0.01, hangoverMs: 500 });
        tracker.reportLevel('u1', 0.05, 0);
        tracker.reportLevel('u2', 0.05, 0);
        expect(tracker.size).toBe(2);

        expect(tracker.clearUser('u1')).toBe(true);
        expect(tracker.clearUser('u1')).toBe(false);
        expect(Array.from(tracker.getSpeakingIds())).toEqual(['u2']);

        expect(tracker.retainUsers(new Set(['u3']))).toBe(true);
        expect(tracker.size).toBe(0);
    });

    it('maps RMS levels smoothly into [0, 1]', () => {
        expect(rmsToMeterLevel(0)).toBe(0);
        expect(rmsToMeterLevel(-0.1)).toBe(0);
        expect(rmsToMeterLevel(0.05)).toBeGreaterThan(0.3);
        expect(rmsToMeterLevel(0.05)).toBeLessThan(0.8);
        expect(rmsToMeterLevel(1.0)).toBe(1);
    });
});
