import { describe, expect, it } from 'vitest';
import {
    AUDIO_CODEC_IDS,
    AUDIO_FRAME_FLAGS,
    AUDIO_FRAME_HEADER_LENGTH,
    AUDIO_PROTOCOL_VERSION,
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
} from '@/components/constants';
import {
    decodeAudioFramePayload,
    encodeAudioFramePayload,
    sequenceDelta,
} from '@/modules/audio/framing';
import { AudioCapabilities, AudioFramePacket, NegotiatedAudioConfig } from '@/modules/audio/types';
import {
    createAudioCapabilitiesMessage,
    createAudioConfigMessage,
    createAudioFrameMessage,
    createAudioMessage,
    parseMessage,
} from '@/modules/protocol';

const TEST_USER_ID = '11111111-2222-3333-4444-555555555555';

describe('audio packet framing and wire protocol', () => {
    it('round-trips framed compressed audio packets with exact header fields', () => {
        const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
        const frame: AudioFramePacket = {
            version: AUDIO_PROTOCOL_VERSION,
            codecId: AUDIO_CODEC_IDS.OPUS,
            flags: AUDIO_FRAME_FLAGS.KEYFRAME | AUDIO_FRAME_FLAGS.FEC,
            channels: 1,
            sequence: 65534,
            timestampMs: 123456789,
            sampleRate: 48000,
            sampleCount: 960,
            payload,
        };

        const encoded = encodeAudioFramePayload(frame);
        expect(encoded.byteLength).toBe(AUDIO_FRAME_HEADER_LENGTH + payload.byteLength);

        const decoded = decodeAudioFramePayload(encoded);
        expect(decoded).not.toBeNull();
        expect(decoded).toEqual(frame);

        const wire = createAudioFrameMessage(TEST_USER_ID, frame);
        expect(wire.byteLength).toBe(
            USER_ID_LENGTH + STREAM_TYPE_LENGTH + AUDIO_FRAME_HEADER_LENGTH + payload.byteLength
        );
        expect(wire[USER_ID_LENGTH]).toBe(STREAM_TYPES.AUDIO_FRAME);

        const parsed = parseMessage(wire.buffer as ArrayBuffer);
        expect(parsed.type).toBe('AUDIO_FRAME');
        if (parsed.type === 'AUDIO_FRAME') {
            expect(parsed.userId).toBe(TEST_USER_ID);
            expect(parsed.rawByteLength).toBe(wire.byteLength);
            expect(parsed.frame).toEqual(frame);
        }
    });

    it('preserves legacy STREAM_TYPES.AUDIO raw PCM packet compatibility', () => {
        const rawPcm = new Uint8Array([0x00, 0x10, 0xff, 0x7f, 0x01, 0x80]);
        const legacyMsg = createAudioMessage(TEST_USER_ID, rawPcm);
        expect(legacyMsg[USER_ID_LENGTH]).toBe(STREAM_TYPES.AUDIO);

        const parsed = parseMessage(legacyMsg.buffer as ArrayBuffer);
        expect(parsed.type).toBe('AUDIO');
        if (parsed.type === 'AUDIO') {
            expect(parsed.userId).toBe(TEST_USER_ID);
            expect(parsed.buffer).toEqual(rawPcm);
        }
    });

    it('round-trips AUDIO_CAPABILITIES and AUDIO_CONFIG control messages', () => {
        const caps: AudioCapabilities = {
            version: AUDIO_PROTOCOL_VERSION,
            encode: ['opus', 'adpcm-ima', 'pcm-int16'],
            decode: ['opus', 'adpcm-ima', 'pcm-int16'],
            preferredSampleRate: 48000,
            frameDurationMs: 20,
            maxBitrate: 32000,
        };
        const capsWire = createAudioCapabilitiesMessage(TEST_USER_ID, caps);
        const parsedCaps = parseMessage(capsWire.buffer as ArrayBuffer);
        expect(parsedCaps).toEqual({
            type: 'AUDIO_CAPABILITIES',
            userId: TEST_USER_ID,
            capabilities: caps,
        });

        const config: NegotiatedAudioConfig = {
            version: AUDIO_PROTOCOL_VERSION,
            codec: 'opus',
            commonDecodeCodecs: ['opus', 'adpcm-ima', 'pcm-int16'],
            sampleRate: 48000,
            channels: 1,
            bitrate: 32000,
            frameDurationMs: 20,
            useLegacyPcm: false,
            reason: 'peer-joined',
        };
        const configWire = createAudioConfigMessage(config);
        const parsedConfig = parseMessage(configWire.buffer as ArrayBuffer);
        expect(parsedConfig).toEqual({
            type: 'AUDIO_CONFIG',
            config,
        });
    });

    it('rejects truncated, invalid-version, unknown-codec, and malformed frames cleanly', () => {
        // Truncated header
        expect(decodeAudioFramePayload(new Uint8Array(AUDIO_FRAME_HEADER_LENGTH - 1))).toBeNull();

        const valid = encodeAudioFramePayload({
            version: AUDIO_PROTOCOL_VERSION,
            codecId: AUDIO_CODEC_IDS.ADPCM_IMA,
            flags: 0,
            channels: 1,
            sequence: 1,
            timestampMs: 20,
            sampleRate: 16000,
            sampleCount: 320,
            payload: new Uint8Array([1, 2, 3, 4]),
        });

        // Wrong protocol version
        const badVersion = valid.slice();
        badVersion[0] = 99;
        expect(decodeAudioFramePayload(badVersion)).toBeNull();

        // Unknown codec ID
        const badCodec = valid.slice();
        badCodec[1] = 250;
        expect(decodeAudioFramePayload(badCodec)).toBeNull();

        // Invalid channels (0 or > 2)
        const zeroChannels = valid.slice();
        zeroChannels[3] = 0;
        expect(decodeAudioFramePayload(zeroChannels)).toBeNull();

        // Zero sample count
        const zeroSamples = valid.slice();
        zeroSamples[12] = 0;
        zeroSamples[13] = 0;
        expect(decodeAudioFramePayload(zeroSamples)).toBeNull();

        // Malformed wire packet parses as UNKNOWN without throwing
        const malformedWire = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + badCodec.length);
        malformedWire[USER_ID_LENGTH] = STREAM_TYPES.AUDIO_FRAME;
        malformedWire.set(badCodec, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
        expect(parseMessage(malformedWire.buffer).type).toBe('UNKNOWN');

        // Too-short wire message
        expect(parseMessage(new ArrayBuffer(10)).type).toBe('UNKNOWN');
    });

    it('computes modular uint16 sequence deltas across wrap-around boundaries', () => {
        expect(sequenceDelta(0, 1)).toBe(1);
        expect(sequenceDelta(10, 10)).toBe(0);
        expect(sequenceDelta(10, 9)).toBe(-1);
        expect(sequenceDelta(65535, 0)).toBe(1);
        expect(sequenceDelta(65534, 1)).toBe(3);
        expect(sequenceDelta(0, 65535)).toBe(-1);
        expect(sequenceDelta(2, 65534)).toBe(-4);
    });
});
