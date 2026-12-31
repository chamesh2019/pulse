import { describe, expect, it, vi } from 'vitest';
import {
    VIDEO_CODEC_IDS,
    VIDEO_FRAME_FLAGS,
    VIDEO_PROTOCOL_VERSION,
} from '@/components/constants';
import {
    detectVideoCapabilities,
    removeVideoCodecFromCapabilities,
    VideoWebCodecsEnv,
} from '@/modules/video/capabilities';
import { fitEvenDimensions, WebCodecsVideoEncoder } from '@/modules/video/encoder';
import {
    computeFrameDifference,
    StaticFrameDetector,
    THUMBNAIL_HEIGHT,
    THUMBNAIL_WIDTH,
} from '@/modules/video/frameDiffer';
import { WebCodecsVideoReceiver } from '@/modules/video/receiver';
import {
    NegotiatedVideoConfig,
    selectLocalVideoEncodeCodec,
    VIDEO_QUALITY_PROFILES,
    VideoCapabilities,
    VideoFramePacket,
} from '@/modules/video/types';

function createSolidRgba(r: number, g: number, b: number): Uint8ClampedArray {
    const out = new Uint8ClampedArray(THUMBNAIL_WIDTH * THUMBNAIL_HEIGHT * 4);
    for (let i = 0; i < out.length; i += 4) {
        out[i] = r;
        out[i + 1] = g;
        out[i + 2] = b;
        out[i + 3] = 255;
    }
    return out;
}

function createMockVideoWebCodecsEnv(options?: {
    supportedEncodeCodecs?: string[];
    supportedDecodeCodecs?: string[];
    supportAnnexB?: boolean;
    failDecode?: boolean;
    attachDescriptionOnKey?: Uint8Array;
}) {
    const encList = options?.supportedEncodeCodecs ?? ['vp09.00.41.08', 'avc1.42002a', 'vp8'];
    const decList = options?.supportedDecodeCodecs ?? ['vp09.00.41.08', 'avc1.42002a', 'vp8'];
    const supportAnnexB = options?.supportAnnexB ?? true;
    const configuredEncoderConfigs: VideoEncoderConfig[] = [];
    const configuredDecoderConfigs: VideoDecoderConfig[] = [];
    let encoderResetCount = 0;
    let mockDecoderQueueSize = 0;
    let decodedFramesCreated = 0;
    let decodedFramesClosed = 0;

    class MockVideoFrame {
        readonly displayWidth: number;
        readonly displayHeight: number;
        readonly codedWidth: number;
        readonly codedHeight: number;
        readonly timestamp: number;
        closed = false;

        constructor(width: number, height: number, timestamp = 0) {
            this.displayWidth = width;
            this.displayHeight = height;
            this.codedWidth = width;
            this.codedHeight = height;
            this.timestamp = timestamp;
        }

        close() {
            if (!this.closed) {
                this.closed = true;
                decodedFramesClosed++;
            }
        }
    }

    class MockEncodedVideoChunk {
        readonly type: EncodedVideoChunkType;
        readonly timestamp: number;
        readonly duration: number | null;
        readonly byteLength: number;
        private readonly bytes: Uint8Array;

        constructor(init: EncodedVideoChunkInit) {
            this.type = init.type;
            this.timestamp = init.timestamp;
            this.duration = init.duration ?? null;
            const raw =
                init.data instanceof Uint8Array
                    ? init.data
                    : new Uint8Array(
                          ArrayBuffer.isView(init.data)
                              ? init.data.buffer
                              : (init.data as ArrayBuffer)
                      );
            this.bytes = raw.slice();
            this.byteLength = this.bytes.byteLength;
        }

        copyTo(dest: BufferSource) {
            const view =
                dest instanceof Uint8Array
                    ? dest
                    : new Uint8Array(
                          ArrayBuffer.isView(dest) ? dest.buffer : (dest as ArrayBuffer)
                      );
            view.set(this.bytes);
        }
    }

    class MockVideoEncoder {
        state: CodecState = 'unconfigured';
        encodeQueueSize = 0;
        private readonly outputCb: EncodedVideoChunkOutputCallback;
        private readonly errorCb: WebCodecsErrorCallback;

        constructor(init: VideoEncoderInit) {
            this.outputCb = init.output;
            this.errorCb = init.error;
        }

        static async isConfigSupported(config: VideoEncoderConfig) {
            const avc = (config as VideoEncoderConfig & { avc?: { format: string } }).avc;
            if (avc?.format === 'annexb' && !supportAnnexB) {
                return { supported: false, config };
            }
            return { supported: encList.includes(config.codec), config };
        }

        configure(config: VideoEncoderConfig) {
            configuredEncoderConfigs.push(config);
            this.state = 'configured';
        }

        reset() {
            encoderResetCount++;
            this.state = 'unconfigured';
        }

        encode(frame: VideoFrame, opts?: VideoEncoderEncodeOptions) {
            if (this.state !== 'configured') {
                this.errorCb(new DOMException('Encoder not configured'));
                return;
            }
            const isKey = Boolean(opts?.keyFrame);
            const payload = new Uint8Array(isKey ? 1200 : 180);
            payload.fill(isKey ? 0xaa : 0x55);
            const chunk = new MockEncodedVideoChunk({
                type: isKey ? 'key' : 'delta',
                timestamp: frame.timestamp,
                duration: 66_000,
                data: payload,
            });
            const meta: EncodedVideoChunkMetadata =
                isKey && options?.attachDescriptionOnKey
                    ? {
                          decoderConfig: {
                              codec: 'avc1.42002a',
                              description: options.attachDescriptionOnKey,
                          },
                      }
                    : {};
            this.outputCb(chunk as unknown as EncodedVideoChunk, meta);
        }

        close() {
            this.state = 'closed';
        }
    }

    class MockVideoDecoder {
        state: CodecState = 'unconfigured';
        get decodeQueueSize(): number {
            return mockDecoderQueueSize;
        }
        private readonly outputCb: VideoFrameOutputCallback;
        private readonly errorCb: WebCodecsErrorCallback;
        private width = 1280;
        private height = 720;

        constructor(init: VideoDecoderInit) {
            this.outputCb = init.output;
            this.errorCb = init.error;
        }

        static async isConfigSupported(config: VideoDecoderConfig) {
            return { supported: decList.includes(config.codec), config };
        }

        configure(config: VideoDecoderConfig) {
            configuredDecoderConfigs.push(config);
            this.width = config.codedWidth ?? 1280;
            this.height = config.codedHeight ?? 720;
            this.state = 'configured';
        }

        decode(chunk: MockEncodedVideoChunk) {
            if (options?.failDecode) {
                this.state = 'closed';
                this.errorCb(new DOMException('Simulated decode error'));
                return;
            }
            decodedFramesCreated++;
            const frame = new MockVideoFrame(this.width, this.height, chunk.timestamp);
            this.outputCb(frame as unknown as VideoFrame);
        }

        close() {
            this.state = 'closed';
        }
    }

    const env: VideoWebCodecsEnv = {
        VideoEncoder: MockVideoEncoder as unknown as typeof VideoEncoder,
        VideoDecoder: MockVideoDecoder as unknown as typeof VideoDecoder,
        VideoFrame: MockVideoFrame as unknown as typeof VideoFrame,
        EncodedVideoChunk: MockEncodedVideoChunk as unknown as typeof EncodedVideoChunk,
    };

    return {
        env,
        MockVideoFrame,
        configuredEncoderConfigs,
        configuredDecoderConfigs,
        getEncoderResetCount: () => encoderResetCount,
        setDecoderQueueSize: (size: number) => {
            mockDecoderQueueSize = size;
        },
        getFrameCounts: () => ({ created: decodedFramesCreated, closed: decodedFramesClosed }),
    };
}

describe('static-frame skipping detector', () => {
    it('skips >85% of unchanged frames on a static screen and wakes immediately on small edits', () => {
        const detector = new StaticFrameDetector({ maxStaticIntervalMs: 2000 });
        const screen = createSolidRgba(30, 32, 40);

        let encodedCount = 0;
        let skippedCount = 0;

        // Simulate 4 seconds of a static screen at 15 fps (60 frames)
        for (let i = 0; i < 60; i++) {
            const { encode } = detector.shouldEncode(screen, i * 66.7);
            if (encode) encodedCount++;
            else skippedCount++;
        }

        // First frame + 2 keepalives at 2s and 4s -> only 3 of 60 frames encoded (95% skipped!)
        expect(encodedCount).toBeLessThanOrEqual(4);
        expect(skippedCount / 60).toBeGreaterThan(0.9);

        // Simulate a small localized typing edit (~20 pixels changed out of 2,304)
        const edited = screen.slice();
        for (let p = 0; p < 20; p++) {
            edited[p * 4] = 220;
            edited[p * 4 + 1] = 220;
            edited[p * 4 + 2] = 220;
        }
        const diff = computeFrameDifference(screen, edited);
        expect(diff.isStatic).toBe(false);

        const wakeDecision = detector.shouldEncode(edited, 4050);
        expect(wakeDecision.encode).toBe(true);

        // Forced keyframe always encodes even when identical
        const forced = detector.shouldEncode(edited, 4060, true);
        expect(forced.encode).toBe(true);
    });

    it('detects tiny cursor/caret moves and subtle dark-mode typing/hover edits while ignoring +-2 YUV rounding noise', () => {
        const detector = new StaticFrameDetector({ maxStaticIntervalMs: 2000 });
        const darkScreen = createSolidRgba(24, 26, 32);

        // Initial frame encodes
        expect(detector.shouldEncode(darkScreen, 0).encode).toBe(true);

        // Minor +-2 rounding noise across a small region still counts as static
        const noisyStatic = darkScreen.slice();
        for (let p = 0; p < 50; p++) {
            noisyStatic[p * 4] = 26; // +2
            noisyStatic[p * 4 + 1] = 25; // -1
        }
        expect(detector.shouldEncode(noisyStatic, 100).encode).toBe(false);

        // Single-cell cursor / caret blink (1 thumbnail pixel with delta 24) wakes immediately
        const cursorMoved = darkScreen.slice();
        cursorMoved[100 * 4] = 48; // +24
        expect(detector.shouldEncode(cursorMoved, 200).encode).toBe(true);

        // Subtle dark-mode hover or small typing edit (3 thumbnail pixels with delta 6) wakes immediately
        const subtleHover = cursorMoved.slice();
        for (let p = 300; p < 303; p++) {
            subtleHover[p * 4] = 30; // +6
            subtleHover[p * 4 + 1] = 32; // +6
            subtleHover[p * 4 + 2] = 38; // +6
        }
        expect(detector.shouldEncode(subtleHover, 300).encode).toBe(true);
    });
});

describe('WebCodecs video capabilities, encoder, and receiver', () => {
    it('probes WebCodecs encode/decode codecs, Annex-B H.264, asymmetric peers, and MSE fallback', async () => {
        const fullMock = createMockVideoWebCodecsEnv({
            supportedEncodeCodecs: ['vp09.00.41.08', 'avc1.42002a', 'vp8'],
            supportedDecodeCodecs: ['vp09.00.41.08', 'avc1.42002a', 'vp8', 'av01.0.08M.08'],
            supportAnnexB: true,
        });
        const detected = await detectVideoCapabilities(fullMock.env);
        expect(detected.h264AnnexB).toBe(true);
        expect(detected.capabilities.encode).toEqual(['vp9', 'h264', 'vp8', 'mse']);
        expect(detected.capabilities.decode).toEqual(['vp9', 'h264', 'vp8', 'av1', 'mse']);

        const noWebCodecs = await detectVideoCapabilities({});
        expect(noWebCodecs.capabilities.encode).toEqual(['mse']);
        expect(noWebCodecs.capabilities.decode).toEqual(['mse']);

        // Asymmetric codec selection
        const roomCfg: NegotiatedVideoConfig = {
            version: 1,
            mode: 'webcodecs',
            codec: 'vp9',
            commonDecodeCodecs: ['vp9', 'h264', 'mse'],
            maxWidth: 1920,
            maxHeight: 1080,
            maxBitrate: 2_500_000,
            reason: 'negotiated',
        };
        const h264OnlyEncoderCaps: VideoCapabilities = {
            version: 1,
            encode: ['h264', 'mse'],
            decode: ['vp9', 'h264', 'mse'],
            maxWidth: 1920,
            maxHeight: 1080,
            maxBitrate: 2_500_000,
        };
        expect(selectLocalVideoEncodeCodec(h264OnlyEncoderCaps, roomCfg)).toBe('h264');

        // Fallback codec removal always preserves mse
        const downgraded = removeVideoCodecFromCapabilities(h264OnlyEncoderCaps, 'h264', 'encode');
        expect(downgraded.encode).toEqual(['mse']);
        expect(removeVideoCodecFromCapabilities(downgraded, 'mse', 'both').encode).toEqual(['mse']);
    });

    it('scales to even dimensions, attaches description on keyframes, and honors keyframe requests & profile switches', () => {
        expect(fitEvenDimensions(2560, 1440, 1920, 1080)).toEqual({ width: 1920, height: 1080 });
        expect(fitEvenDimensions(1365, 767, 1920, 1080)).toEqual({ width: 1364, height: 766 });

        const avcC = new Uint8Array([1, 2, 3, 4]);
        const mock = createMockVideoWebCodecsEnv({ attachDescriptionOnKey: avcC });
        const emitted: VideoFramePacket[] = [];

        const encoder = new WebCodecsVideoEncoder({
            codec: 'h264',
            profile: VIDEO_QUALITY_PROFILES.balance,
            h264AnnexB: false,
            env: mock.env,
            onEncoded: (p) => emitted.push(p),
            onError: (e) => {
                throw e;
            },
        });

        const frame1 = new mock.MockVideoFrame(1920, 1080, 0) as unknown as VideoFrame;
        const frame2 = new mock.MockVideoFrame(1920, 1080, 66_000) as unknown as VideoFrame;
        const frame3 = new mock.MockVideoFrame(1920, 1080, 132_000) as unknown as VideoFrame;

        encoder.encodeFrame(frame1, 0);
        encoder.encodeFrame(frame2, 66);
        encoder.requestKeyframe();
        encoder.encodeFrame(frame3, 132);

        expect(emitted.length).toBe(3);
        expect((emitted[0].flags & VIDEO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(true);
        expect(emitted[0].description).toEqual(avcC);
        expect((emitted[1].flags & VIDEO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(false);
        expect(emitted[1].description).toBeNull();
        expect((emitted[2].flags & VIDEO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(true);
        expect(emitted[2].description).toEqual(avcC);

        // Live quality profile update reconfigures bitrate & forces keyframe
        encoder.updateProfile(VIDEO_QUALITY_PROFILES.low);
        const frame4 = new mock.MockVideoFrame(1920, 1080, 200_000) as unknown as VideoFrame;
        encoder.encodeFrame(frame4, 200);
        expect(emitted[3].width).toBe(1280);
        expect(emitted[3].height).toBe(720);
        expect((emitted[3].flags & VIDEO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(true);
        expect(mock.getEncoderResetCount()).toBe(1);

        encoder.close();
    });

    it('normalizes large system-uptime timestamps to monotonic 0-based ms and handles decoder queue backpressure', () => {
        const mock = createMockVideoWebCodecsEnv();
        const emitted: VideoFramePacket[] = [];

        const encoder = new WebCodecsVideoEncoder({
            codec: 'vp9',
            profile: VIDEO_QUALITY_PROFILES.balance,
            env: mock.env,
            onEncoded: (p) => emitted.push(p),
            onError: (e) => {
                throw e;
            },
        });

        // Simulate a system uptime > 49.7 days (which would wrap a raw uint32 ms timestamp)
        const baseUptimeUs = 5_000_000_000_000;
        encoder.encodeFrame(
            new mock.MockVideoFrame(1920, 1080, baseUptimeUs) as unknown as VideoFrame,
            1000
        );
        encoder.encodeFrame(
            new mock.MockVideoFrame(1920, 1080, baseUptimeUs + 66_000) as unknown as VideoFrame,
            1066
        );
        // Even if a slightly earlier timestamp sneaks in, wire timestamp stays strictly monotonic
        encoder.encodeFrame(
            new mock.MockVideoFrame(1920, 1080, baseUptimeUs + 50_000) as unknown as VideoFrame,
            1132
        );

        expect(emitted.map((f) => f.timestampMs)).toEqual([0, 66, 67]);
        expect(mock.configuredEncoderConfigs[0]?.hardwareAcceleration).toBe('no-preference');
        encoder.close();

        // Decoder queue backpressure guard drops deltas and requests a recovery keyframe
        const rendered: VideoFrame[] = [];
        const onRequestKeyframe = vi.fn();
        let clockMs = 1000;
        const receiver = new WebCodecsVideoReceiver({
            sink: {
                onFrame: (f) => {
                    rendered.push(f);
                    f.close();
                },
            },
            onRequestKeyframe,
            keyframeRequestCooldownMs: 1000,
            now: () => clockMs,
            env: mock.env,
        });

        const makePacket = (seq: number, key: boolean): VideoFramePacket => ({
            version: VIDEO_PROTOCOL_VERSION,
            codecId: VIDEO_CODEC_IDS.VP9,
            flags: key ? VIDEO_FRAME_FLAGS.KEYFRAME : VIDEO_FRAME_FLAGS.NONE,
            sequence: seq,
            timestampMs: seq * 66,
            width: 1920,
            height: 1080,
            frameRate: 15,
            durationMs: 66,
            description: null,
            payload: new Uint8Array([1, 2, 3, 4]),
        });

        receiver.receiveFrame(makePacket(0, true));
        expect(rendered.length).toBe(1);

        // Simulate slow GPU decoder backlog (> 8 queued chunks)
        mock.setDecoderQueueSize(10);
        receiver.receiveFrame(makePacket(1, false));
        expect(rendered.length).toBe(1);
        expect(onRequestKeyframe).toHaveBeenCalledTimes(1);

        // Queue drains and recovery keyframe resumes decoding
        mock.setDecoderQueueSize(0);
        clockMs += 1500;
        receiver.receiveFrame(makePacket(2, true));
        expect(rendered.length).toBe(2);
        receiver.close();
    });

    it('gates delta frames until keyframe, handles packet loss with throttled keyframe requests, and triggers codec fallback on repeated decode errors', () => {
        const mock = createMockVideoWebCodecsEnv();
        const rendered: VideoFrame[] = [];
        let clockMs = 1000;
        const onRequestKeyframe = vi.fn();

        const receiver = new WebCodecsVideoReceiver({
            sink: {
                onFrame: (f) => {
                    rendered.push(f);
                    f.close();
                },
            },
            onRequestKeyframe,
            keyframeRequestCooldownMs: 1500,
            now: () => clockMs,
            env: mock.env,
        });

        const makePacket = (seq: number, key: boolean, width = 1920, height = 1080): VideoFramePacket => ({
            version: VIDEO_PROTOCOL_VERSION,
            codecId: VIDEO_CODEC_IDS.VP9,
            flags: key ? VIDEO_FRAME_FLAGS.KEYFRAME : VIDEO_FRAME_FLAGS.NONE,
            sequence: seq,
            timestampMs: seq * 66,
            width,
            height,
            frameRate: 15,
            durationMs: 66,
            description: null,
            payload: new Uint8Array([1, 2, 3, 4]),
        });

        // Late joiner gets delta first -> dropped & requests keyframe once (cooldown suppresses 2nd)
        receiver.receiveFrame(makePacket(10, false));
        clockMs += 100;
        receiver.receiveFrame(makePacket(11, false));
        expect(rendered.length).toBe(0);
        expect(onRequestKeyframe).toHaveBeenCalledTimes(1);

        // Keyframe arrives -> decodes immediately, followed by delta
        receiver.receiveFrame(makePacket(12, true));
        receiver.receiveFrame(makePacket(13, false));
        expect(rendered.length).toBe(2);

        // Duplicate / out-of-order dropped cleanly
        receiver.receiveFrame(makePacket(13, false));
        receiver.receiveFrame(makePacket(12, true));
        expect(receiver.getStats().droppedOutOfOrderFrames).toBe(2);

        // Sequence gap (14 lost, 15 delta arrives) -> drops delta & requests keyframe after cooldown
        clockMs += 2000;
        receiver.receiveFrame(makePacket(15, false));
        expect(rendered.length).toBe(2);
        expect(onRequestKeyframe).toHaveBeenCalledTimes(2);

        // Recovery keyframe (with resolution change to 720p) -> reconfigures & renders
        receiver.receiveFrame(makePacket(16, true, 1280, 720));
        expect(rendered.length).toBe(3);
        expect(mock.configuredDecoderConfigs.length).toBe(2);
        expect(mock.getFrameCounts().created).toBe(mock.getFrameCounts().closed);
        receiver.close();

        // Repeated decode errors trigger onCodecFailure once for fallback renegotiation
        const failingMock = createMockVideoWebCodecsEnv({ failDecode: true });
        const onCodecFailure = vi.fn();
        const failingReceiver = new WebCodecsVideoReceiver({
            sink: { onFrame: (f) => f.close() },
            onCodecFailure,
            env: failingMock.env,
        });
        failingReceiver.receiveFrame(makePacket(0, true));
        failingReceiver.receiveFrame(makePacket(1, true));
        expect(onCodecFailure).not.toHaveBeenCalled();
        failingReceiver.receiveFrame(makePacket(2, true));
        expect(onCodecFailure).toHaveBeenCalledTimes(1);
        expect(onCodecFailure.mock.calls[0][0]).toBe('vp9');
        failingReceiver.close();
    });
});
