/**
 * Lightweight audio resampling and sample format conversion utilities.
 * Uses simple box-averaging when downsampling to reduce aliasing, paired with
 * linear interpolation for arbitrary rate conversions (e.g. 44.1kHz <-> 48kHz, 48kHz -> 16kHz).
 */
export function resampleFloat32(
    input: Float32Array,
    fromRate: number,
    toRate: number
): Float32Array {
    if (input.length === 0 || fromRate === toRate) {
        return input;
    }

    const ratio = fromRate / toRate;
    const outputLength = Math.max(1, Math.round(input.length / ratio));
    const output = new Float32Array(outputLength);

    if (ratio > 1) {
        // Downsampling: average over input window covering each output sample
        for (let i = 0; i < outputLength; i++) {
            const start = i * ratio;
            const end = Math.min((i + 1) * ratio, input.length);
            const firstIdx = Math.floor(start);
            const lastIdx = Math.min(Math.ceil(end), input.length);

            let sum = 0;
            let weightSum = 0;
            for (let j = firstIdx; j < lastIdx; j++) {
                const segStart = Math.max(start, j);
                const segEnd = Math.min(end, j + 1);
                const weight = Math.max(0, segEnd - segStart);
                if (weight > 0) {
                    sum += input[j] * weight;
                    weightSum += weight;
                }
            }
            output[i] = weightSum > 0 ? sum / weightSum : 0;
        }
    } else {
        // Upsampling: linear interpolation
        for (let i = 0; i < outputLength; i++) {
            const pos = i * ratio;
            const idx = Math.floor(pos);
            const frac = pos - idx;
            const s0 = input[Math.min(idx, input.length - 1)];
            const s1 = input[Math.min(idx + 1, input.length - 1)];
            output[i] = s0 + (s1 - s0) * frac;
        }
    }

    return output;
}

export function float32ToInt16(input: Float32Array): Int16Array {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
        const clamped = Math.max(-1, Math.min(1, input[i]));
        out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
}

export function int16ToFloat32(input: Int16Array): Float32Array {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
        const s = input[i];
        out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
    }
    return out;
}

export function computeRms(input: Float32Array): number {
    if (input.length === 0) return 0;
    let sumSq = 0;
    for (let i = 0; i < input.length; i++) {
        const s = input[i];
        sumSq += s * s;
    }
    return Math.sqrt(sumSq / input.length);
}
