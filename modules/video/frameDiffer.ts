/**
 * Fast pixel-difference static-frame detector for screen sharing.
 *
 * Compares downsampled RGBA thumbnails (160x90 = 14,400 pixels) to detect
 * genuinely unchanged digital desktop screens while staying sensitive to
 * small localized edits (mouse cursor movement, single-character typing,
 * dark-mode hover states, subtle UI transitions).
 */

export interface FrameDiffMetrics {
    meanAbsDiff: number;
    changedPixelRatio: number;
    changedPixels: number;
    maxChannelDiff: number;
    isStatic: boolean;
}

export interface StaticFrameDetectorOptions {
    /** Mean RGB channel diff (0..255) below which frame may be considered static. */
    meanDiffThreshold?: number;
    /** Optional ratio of changed pixels above which frame is active (overrides minChangedPixels when set). */
    changedRatioThreshold?: number;
    /** Minimum number of thumbnail pixels exceeding pixelDeltaThreshold to mark frame active. */
    minChangedPixels?: number;
    /** Per-pixel max channel delta (0..255) to count a pixel as changed. */
    pixelDeltaThreshold?: number;
    /** Single-pixel channel spike (0..255) that immediately wakes encoding (catches tiny cursor/caret moves). */
    singlePixelSpikeThreshold?: number;
    /** Maximum elapsed ms before forcing a keepalive frame while static. */
    maxStaticIntervalMs?: number;
}

export const THUMBNAIL_WIDTH = 160;
export const THUMBNAIL_HEIGHT = 90;

export function computeFrameDifference(
    prevRgba: Uint8ClampedArray | Uint8Array,
    currRgba: Uint8ClampedArray | Uint8Array,
    options?: Pick<
        StaticFrameDetectorOptions,
        | 'meanDiffThreshold'
        | 'changedRatioThreshold'
        | 'minChangedPixels'
        | 'pixelDeltaThreshold'
        | 'singlePixelSpikeThreshold'
    >
): FrameDiffMetrics {
    const len = Math.min(prevRgba.length, currRgba.length);
    const pixelCount = Math.floor(len / 4);
    if (pixelCount === 0) {
        return {
            meanAbsDiff: 255,
            changedPixelRatio: 1,
            changedPixels: 0,
            maxChannelDiff: 255,
            isStatic: false,
        };
    }

    const meanDiffThreshold = options?.meanDiffThreshold ?? 0.35;
    const pixelDeltaThreshold = options?.pixelDeltaThreshold ?? 4;
    const singlePixelSpikeThreshold = options?.singlePixelSpikeThreshold ?? 16;
    const minChangedPixels =
        options?.minChangedPixels ??
        (options?.changedRatioThreshold !== undefined
            ? Math.max(1, Math.ceil(pixelCount * options.changedRatioThreshold))
            : 2);

    let totalDiff = 0;
    let changedPixels = 0;
    let maxChannelDiff = 0;

    for (let i = 0; i < pixelCount * 4; i += 4) {
        const dr = Math.abs(currRgba[i] - prevRgba[i]);
        const dg = Math.abs(currRgba[i + 1] - prevRgba[i + 1]);
        const db = Math.abs(currRgba[i + 2] - prevRgba[i + 2]);
        totalDiff += (dr + dg + db) / 3;

        const peak = dr >= dg ? (dr >= db ? dr : db) : dg >= db ? dg : db;
        if (peak > maxChannelDiff) {
            maxChannelDiff = peak;
        }
        if (peak >= pixelDeltaThreshold) {
            changedPixels++;
        }
    }

    const meanAbsDiff = totalDiff / pixelCount;
    const changedPixelRatio = changedPixels / pixelCount;
    const isStatic =
        meanAbsDiff < meanDiffThreshold &&
        changedPixels < minChangedPixels &&
        maxChannelDiff < singlePixelSpikeThreshold;

    return { meanAbsDiff, changedPixelRatio, changedPixels, maxChannelDiff, isStatic };
}

export class StaticFrameDetector {
    private prevRgba: Uint8ClampedArray | null = null;
    private lastEncodedAtMs = -Infinity;
    private readonly options: {
        meanDiffThreshold: number;
        changedRatioThreshold?: number;
        minChangedPixels?: number;
        pixelDeltaThreshold: number;
        singlePixelSpikeThreshold: number;
        maxStaticIntervalMs: number;
    };

    constructor(options?: StaticFrameDetectorOptions) {
        this.options = {
            meanDiffThreshold: options?.meanDiffThreshold ?? 0.35,
            changedRatioThreshold: options?.changedRatioThreshold,
            minChangedPixels: options?.minChangedPixels,
            pixelDeltaThreshold: options?.pixelDeltaThreshold ?? 4,
            singlePixelSpikeThreshold: options?.singlePixelSpikeThreshold ?? 16,
            maxStaticIntervalMs: options?.maxStaticIntervalMs ?? 2000,
        };
    }

    /**
     * Returns true if this frame should be encoded, false if it can be skipped as static.
     */
    shouldEncode(
        currRgba: Uint8ClampedArray | Uint8Array,
        nowMs: number,
        forceEncode = false
    ): { encode: boolean; metrics: FrameDiffMetrics } {
        if (forceEncode || !this.prevRgba || this.prevRgba.length !== currRgba.length) {
            this.prevRgba = new Uint8ClampedArray(currRgba);
            this.lastEncodedAtMs = nowMs;
            return {
                encode: true,
                metrics: {
                    meanAbsDiff: 255,
                    changedPixelRatio: 1,
                    changedPixels: Math.floor(currRgba.length / 4),
                    maxChannelDiff: 255,
                    isStatic: false,
                },
            };
        }

        const metrics = computeFrameDifference(this.prevRgba, currRgba, this.options);
        const keepaliveDue = nowMs - this.lastEncodedAtMs >= this.options.maxStaticIntervalMs;

        if (!metrics.isStatic || keepaliveDue) {
            this.prevRgba.set(currRgba);
            this.lastEncodedAtMs = nowMs;
            return { encode: true, metrics };
        }

        return { encode: false, metrics };
    }

    reset(): void {
        this.prevRgba = null;
        this.lastEncodedAtMs = -Infinity;
    }
}
