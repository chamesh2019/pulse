import {
    AUDIO_FRAME_HEADER_LENGTH,
    AUDIO_PROTOCOL_VERSION,
} from '@/components/constants';
import { AudioCodecId, AudioFramePacket, codecIdToName } from './types';

/**
 * Binary layout (14-byte header + variable payload):
 *   [0]      version (u8)
 *   [1]      codecId (u8)
 *   [2]      flags (u8)
 *   [3]      channels (u8)
 *   [4..5]   sequence (u16 LE)
 *   [6..9]   timestampMs (u32 LE)
 *   [10..11] sampleRateDiv100 (u16 LE)
 *   [12..13] sampleCount (u16 LE)
 *   [14..]   encoded payload bytes
 */
export function encodeAudioFramePayload(frame: AudioFramePacket): Uint8Array {
    const out = new Uint8Array(AUDIO_FRAME_HEADER_LENGTH + frame.payload.byteLength);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    out[0] = frame.version & 0xff;
    out[1] = frame.codecId & 0xff;
    out[2] = frame.flags & 0xff;
    out[3] = frame.channels & 0xff;
    view.setUint16(4, frame.sequence & 0xffff, true);
    view.setUint32(6, frame.timestampMs >>> 0, true);
    view.setUint16(10, Math.round(frame.sampleRate / 100) & 0xffff, true);
    view.setUint16(12, frame.sampleCount & 0xffff, true);
    out.set(frame.payload, AUDIO_FRAME_HEADER_LENGTH);

    return out;
}

export function decodeAudioFramePayload(bytes: Uint8Array): AudioFramePacket | null {
    if (bytes.byteLength < AUDIO_FRAME_HEADER_LENGTH) {
        return null;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = bytes[0];
    if (version !== AUDIO_PROTOCOL_VERSION) {
        return null;
    }

    const codecId = bytes[1];
    if (codecIdToName(codecId) === null) {
        return null;
    }

    const flags = bytes[2];
    const channels = bytes[3];
    if (channels < 1 || channels > 2) {
        return null;
    }

    const sequence = view.getUint16(4, true);
    const timestampMs = view.getUint32(6, true);
    const sampleRateDiv100 = view.getUint16(10, true);
    const sampleCount = view.getUint16(12, true);

    const sampleRate = sampleRateDiv100 * 100;
    if (sampleRate < 8000 || sampleRate > 96000 || sampleCount === 0) {
        return null;
    }

    const payload = bytes.slice(AUDIO_FRAME_HEADER_LENGTH);

    return {
        version,
        codecId: codecId as AudioCodecId,
        flags,
        channels,
        sequence,
        timestampMs,
        sampleRate,
        sampleCount,
        payload,
    };
}

/**
 * Computes signed modular uint16 delta: next - prev in [-32768, 32767].
 * Positive values mean `next` is ahead of `prev`; 0 means duplicate; negative means older/out-of-order.
 */
export function sequenceDelta(prevSeq: number, nextSeq: number): number {
    const diff = (nextSeq - prevSeq) & 0xffff;
    return diff >= 0x8000 ? diff - 0x10000 : diff;
}
