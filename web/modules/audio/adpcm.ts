/**
 * Self-contained 4-bit IMA-ADPCM (DVI-ADPCM) encoder/decoder.
 *
 * Each encoded frame starts with a 4-byte block header:
 *   [0..1] predictor (int16 LE) — exact first sample value
 *   [2]    stepIndex (uint8, 0..88)
 *   [3]    reserved (0)
 * Followed by packed 4-bit nibbles (low nibble first, then high nibble)
 * for samples[1..N-1].
 *
 * Because each frame carries its own predictor and step index, packet loss
 * never causes persistent decoder drift across subsequent frames.
 */

const IMA_STEP_TABLE = new Int32Array([
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
    598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
    2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
    6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
    18500, 20350, 22385, 24623, 27086, 29794, 32767,
]);

const IMA_INDEX_TABLE = new Int8Array([
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8,
]);

export const ADPCM_BLOCK_HEADER_BYTES = 4;

function clampInt16(value: number): number {
    if (value > 32767) return 32767;
    if (value < -32768) return -32768;
    return value;
}

function clampStepIndex(index: number): number {
    if (index < 0) return 0;
    if (index > 88) return 88;
    return index;
}

export interface AdpcmEncodeState {
    stepIndex: number;
}

export function encodeAdpcmIma(
    samples: Int16Array,
    state?: AdpcmEncodeState
): Uint8Array {
    const count = samples.length;
    if (count === 0) {
        return new Uint8Array(0);
    }

    const nibbleCount = Math.max(0, count - 1);
    const dataBytes = Math.ceil(nibbleCount / 2);
    const out = new Uint8Array(ADPCM_BLOCK_HEADER_BYTES + dataBytes);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    let predictor = samples[0];
    let stepIndex = clampStepIndex(state ? state.stepIndex : 0);

    view.setInt16(0, predictor, true);
    out[2] = stepIndex;
    out[3] = 0;

    let outOffset = ADPCM_BLOCK_HEADER_BYTES;
    let lowNibble = true;
    let currentByte = 0;

    for (let i = 1; i < count; i++) {
        let diff = samples[i] - predictor;
        let code = 0;
        if (diff < 0) {
            code = 8;
            diff = -diff;
        }

        let step = IMA_STEP_TABLE[stepIndex];
        let vpdiff = step >> 3;

        if (diff >= step) {
            code |= 4;
            diff -= step;
            vpdiff += step;
        }
        step >>= 1;
        if (diff >= step) {
            code |= 2;
            diff -= step;
            vpdiff += step;
        }
        step >>= 1;
        if (diff >= step) {
            code |= 1;
            vpdiff += step;
        }

        predictor = clampInt16((code & 8) ? predictor - vpdiff : predictor + vpdiff);
        stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[code]);

        if (lowNibble) {
            currentByte = code & 0x0f;
            lowNibble = false;
        } else {
            out[outOffset++] = currentByte | ((code & 0x0f) << 4);
            currentByte = 0;
            lowNibble = true;
        }
    }

    if (!lowNibble) {
        out[outOffset] = currentByte;
    }

    if (state) {
        state.stepIndex = stepIndex;
    }

    return out;
}

export function decodeAdpcmIma(
    encoded: Uint8Array,
    expectedSampleCount: number
): Int16Array | null {
    if (expectedSampleCount <= 0) {
        return new Int16Array(0);
    }
    if (encoded.byteLength < ADPCM_BLOCK_HEADER_BYTES) {
        return null;
    }

    const requiredNibbles = Math.max(0, expectedSampleCount - 1);
    const requiredBytes = ADPCM_BLOCK_HEADER_BYTES + Math.ceil(requiredNibbles / 2);
    if (encoded.byteLength < requiredBytes) {
        return null;
    }

    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    let predictor = view.getInt16(0, true);
    let stepIndex = encoded[2];
    if (stepIndex > 88) {
        return null;
    }

    const out = new Int16Array(expectedSampleCount);
    out[0] = predictor;

    let inOffset = ADPCM_BLOCK_HEADER_BYTES;
    let lowNibble = true;
    let byteVal = 0;

    for (let i = 1; i < expectedSampleCount; i++) {
        let code: number;
        if (lowNibble) {
            byteVal = encoded[inOffset++];
            code = byteVal & 0x0f;
            lowNibble = false;
        } else {
            code = (byteVal >> 4) & 0x0f;
            lowNibble = true;
        }

        const step = IMA_STEP_TABLE[stepIndex];
        let vpdiff = step >> 3;
        if (code & 4) vpdiff += step;
        if (code & 2) vpdiff += step >> 1;
        if (code & 1) vpdiff += step >> 2;

        predictor = clampInt16((code & 8) ? predictor - vpdiff : predictor + vpdiff);
        stepIndex = clampStepIndex(stepIndex + IMA_INDEX_TABLE[code]);
        out[i] = predictor;
    }

    return out;
}
