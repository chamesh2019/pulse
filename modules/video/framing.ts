import {
    VIDEO_FRAME_FLAGS,
    VIDEO_FRAME_HEADER_LENGTH,
    VIDEO_PROTOCOL_VERSION,
} from '@/components/constants';
import { VideoCodecId, VideoFramePacket, videoCodecIdToName } from './types';

/**
 * Binary layout (20-byte header + optional codec description + encoded payload):
 *   [0]      version (u8)
 *   [1]      codecId (u8: 1=VP9, 2=H264, 3=VP8, 4=AV1)
 *   [2]      flags (u8 bitmask: KEYFRAME=0x01, HAS_DESCRIPTION=0x02, CONFIG_CHANGE=0x04)
 *   [3]      reserved (u8 = 0)
 *   [4..5]   sequence (u16 LE)
 *   [6..9]   timestampMs (u32 LE)
 *   [10..11] width (u16 LE)
 *   [12..13] height (u16 LE)
 *   [14..15] frameRate (u16 LE)
 *   [16..17] descriptionLength (u16 LE)
 *   [18..19] durationMs (u16 LE)
 *   [20 .. 20+descLen-1] codecDescription bytes (optional)
 *   [20+descLen .. end]  encoded chunk bytes
 */
export function encodeVideoFramePayload(frame: VideoFramePacket): Uint8Array {
    const desc = frame.description;
    const descLen = desc ? desc.byteLength : 0;
    const flags = descLen > 0 ? frame.flags | VIDEO_FRAME_FLAGS.HAS_DESCRIPTION : frame.flags & ~VIDEO_FRAME_FLAGS.HAS_DESCRIPTION;

    const out = new Uint8Array(VIDEO_FRAME_HEADER_LENGTH + descLen + frame.payload.byteLength);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    out[0] = frame.version & 0xff;
    out[1] = frame.codecId & 0xff;
    out[2] = flags & 0xff;
    out[3] = 0;
    view.setUint16(4, frame.sequence & 0xffff, true);
    view.setUint32(6, frame.timestampMs >>> 0, true);
    view.setUint16(10, frame.width & 0xffff, true);
    view.setUint16(12, frame.height & 0xffff, true);
    view.setUint16(14, Math.max(1, Math.round(frame.frameRate)) & 0xffff, true);
    view.setUint16(16, descLen & 0xffff, true);
    view.setUint16(18, Math.max(0, Math.round(frame.durationMs)) & 0xffff, true);

    if (desc && descLen > 0) {
        out.set(desc, VIDEO_FRAME_HEADER_LENGTH);
    }
    out.set(frame.payload, VIDEO_FRAME_HEADER_LENGTH + descLen);

    return out;
}

export function decodeVideoFramePayload(bytes: Uint8Array): VideoFramePacket | null {
    if (bytes.byteLength < VIDEO_FRAME_HEADER_LENGTH) {
        return null;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = bytes[0];
    if (version !== VIDEO_PROTOCOL_VERSION) {
        return null;
    }

    const codecId = bytes[1];
    if (videoCodecIdToName(codecId) === null) {
        return null;
    }

    const flags = bytes[2];
    const sequence = view.getUint16(4, true);
    const timestampMs = view.getUint32(6, true);
    const width = view.getUint16(10, true);
    const height = view.getUint16(12, true);
    const frameRate = view.getUint16(14, true);
    const descLen = view.getUint16(16, true);
    const durationMs = view.getUint16(18, true);

    if (width < 16 || height < 16 || width > 7680 || height > 4320) {
        return null;
    }

    const payloadStart = VIDEO_FRAME_HEADER_LENGTH + descLen;
    if (payloadStart > bytes.byteLength || bytes.byteLength - payloadStart === 0) {
        return null;
    }

    const description =
        descLen > 0 ? bytes.slice(VIDEO_FRAME_HEADER_LENGTH, payloadStart) : null;
    const payload = bytes.slice(payloadStart);

    return {
        version,
        codecId: codecId as VideoCodecId,
        flags,
        sequence,
        timestampMs,
        width,
        height,
        frameRate: frameRate || 15,
        durationMs,
        description,
        payload,
    };
}
