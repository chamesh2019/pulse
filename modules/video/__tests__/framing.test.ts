import { describe, expect, it } from 'vitest';
import {
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
    VIDEO_CODEC_IDS,
    VIDEO_FRAME_FLAGS,
    VIDEO_FRAME_HEADER_LENGTH,
    VIDEO_PROTOCOL_VERSION,
} from '@/components/constants';
import {
    createVideoCapabilitiesMessage,
    createVideoConfigMessage,
    createVideoFrameMessage,
    createVideoKeyframeRequestMessage,
    parseMessage,
} from '@/modules/protocol';
import {
    decodeVideoFramePayload,
    encodeVideoFramePayload,
} from '@/modules/video/framing';
import {
    NegotiatedVideoConfig,
    VideoCapabilities,
    VideoFramePacket,
} from '@/modules/video/types';

const TEST_USER_ID = '11111111-2222-3333-4444-555555555555';

describe('video packet framing and control protocol', () => {
    it('round-trips keyframes with codec description and delta frames without description', () => {
        const avcDescription = new Uint8Array([0x01, 0x42, 0x00, 0x2a, 0xff, 0xe1]);
        const keyPayload = new Uint8Array([0x00, 0x00, 0x01, 0x65, 0xaa, 0xbb, 0xcc]);

        const keyFrame: VideoFramePacket = {
            version: VIDEO_PROTOCOL_VERSION,
            codecId: VIDEO_CODEC_IDS.H264,
            flags:
                VIDEO_FRAME_FLAGS.KEYFRAME |
                VIDEO_FRAME_FLAGS.HAS_DESCRIPTION |
                VIDEO_FRAME_FLAGS.CONFIG_CHANGE,
            sequence: 42,
            timestampMs: 987654,
            width: 1920,
            height: 1080,
            frameRate: 15,
            durationMs: 67,
            description: avcDescription,
            payload: keyPayload,
        };

        const encodedKey = encodeVideoFramePayload(keyFrame);
        expect(encodedKey.byteLength).toBe(
            VIDEO_FRAME_HEADER_LENGTH + avcDescription.byteLength + keyPayload.byteLength
        );
        expect(decodeVideoFramePayload(encodedKey)).toEqual(keyFrame);

        const wireKey = createVideoFrameMessage(TEST_USER_ID, keyFrame);
        expect(wireKey[USER_ID_LENGTH]).toBe(STREAM_TYPES.VIDEO_FRAME);
        const parsedKey = parseMessage(wireKey.buffer as ArrayBuffer);
        expect(parsedKey.type).toBe('VIDEO_FRAME');
        if (parsedKey.type === 'VIDEO_FRAME') {
            expect(parsedKey.userId).toBe(TEST_USER_ID);
            expect(parsedKey.rawByteLength).toBe(wireKey.byteLength);
            expect(parsedKey.frame).toEqual(keyFrame);
        }

        // Delta frame without codec description
        const deltaFrame: VideoFramePacket = {
            version: VIDEO_PROTOCOL_VERSION,
            codecId: VIDEO_CODEC_IDS.VP9,
            flags: VIDEO_FRAME_FLAGS.NONE,
            sequence: 43,
            timestampMs: 987720,
            width: 1920,
            height: 1080,
            frameRate: 15,
            durationMs: 66,
            description: null,
            payload: new Uint8Array([0x82, 0x49, 0x83, 0x42]),
        };

        const encodedDelta = encodeVideoFramePayload(deltaFrame);
        expect(encodedDelta.byteLength).toBe(
            VIDEO_FRAME_HEADER_LENGTH + deltaFrame.payload.byteLength
        );
        expect(decodeVideoFramePayload(encodedDelta)).toEqual(deltaFrame);
    });

    it('round-trips VIDEO_CAPABILITIES, VIDEO_CONFIG, and VIDEO_KEYFRAME_REQUEST', () => {
        const caps: VideoCapabilities = {
            version: VIDEO_PROTOCOL_VERSION,
            encode: ['vp9', 'h264', 'vp8', 'mse'],
            decode: ['vp9', 'h264', 'vp8', 'mse'],
            maxWidth: 1920,
            maxHeight: 1080,
            maxBitrate: 2_500_000,
        };
        const capsWire = createVideoCapabilitiesMessage(TEST_USER_ID, caps);
        expect(parseMessage(capsWire.buffer as ArrayBuffer)).toEqual({
            type: 'VIDEO_CAPABILITIES',
            userId: TEST_USER_ID,
            capabilities: caps,
        });

        const cfg: NegotiatedVideoConfig = {
            version: VIDEO_PROTOCOL_VERSION,
            mode: 'webcodecs',
            codec: 'vp9',
            commonDecodeCodecs: ['vp9', 'h264', 'mse'],
            maxWidth: 1920,
            maxHeight: 1080,
            maxBitrate: 2_500_000,
            reason: 'peer-joined',
        };
        const cfgWire = createVideoConfigMessage(cfg);
        expect(parseMessage(cfgWire.buffer as ArrayBuffer)).toEqual({
            type: 'VIDEO_CONFIG',
            config: cfg,
        });

        const pliWire = createVideoKeyframeRequestMessage(TEST_USER_ID);
        expect(pliWire.byteLength).toBe(USER_ID_LENGTH + STREAM_TYPE_LENGTH);
        expect(parseMessage(pliWire.buffer as ArrayBuffer)).toEqual({
            type: 'VIDEO_KEYFRAME_REQUEST',
            userId: TEST_USER_ID,
        });
    });

    it('rejects malformed, truncated, or out-of-bounds video frames safely', () => {
        expect(decodeVideoFramePayload(new Uint8Array(VIDEO_FRAME_HEADER_LENGTH - 1))).toBeNull();

        const valid = encodeVideoFramePayload({
            version: VIDEO_PROTOCOL_VERSION,
            codecId: VIDEO_CODEC_IDS.VP9,
            flags: VIDEO_FRAME_FLAGS.KEYFRAME,
            sequence: 1,
            timestampMs: 0,
            width: 1280,
            height: 720,
            frameRate: 15,
            durationMs: 66,
            description: null,
            payload: new Uint8Array([1, 2, 3, 4]),
        });

        // Bad protocol version
        const badVersion = valid.slice();
        badVersion[0] = 9;
        expect(decodeVideoFramePayload(badVersion)).toBeNull();

        // Unknown codec
        const badCodec = valid.slice();
        badCodec[1] = 99;
        expect(decodeVideoFramePayload(badCodec)).toBeNull();

        // Invalid dimensions (width = 0)
        const badWidth = valid.slice();
        badWidth[10] = 0;
        badWidth[11] = 0;
        expect(decodeVideoFramePayload(badWidth)).toBeNull();

        // Overflowing descriptionLength (leaves 0 payload bytes)
        const badDescLen = valid.slice();
        const view = new DataView(badDescLen.buffer);
        view.setUint16(16, 100, true);
        expect(decodeVideoFramePayload(badDescLen)).toBeNull();
    });
});
