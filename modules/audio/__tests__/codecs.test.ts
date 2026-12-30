import { describe, expect, it, vi } from 'vitest';
import {
    AUDIO_CODEC_IDS,
    AUDIO_FRAME_FLAGS,
    AUDIO_PROTOCOL_VERSION,
} from '@/components/constants';
import { decodeAdpcmIma, encodeAdpcmIma } from '@/modules/audio/adpcm';
import {
    detectAudioCapabilities,
    removeCodecFromCapabilities,
    WebCodecsEnv,
} from '@/modules/audio/capabilities';
import {
    AdpcmImaDecoder,
    AdpcmImaEncoder,
    OpusWebCodecsDecoder,
    OpusWebCodecsEncoder,
} from '@/modules/audio/codecs';
import { float32ToInt16, int16ToFloat32, resampleFloat32 } from '@/modules/audio/resampler';
import {
    AudioCapabilities,
    AudioFramePacket,
    EncodedAudioOutput,
    NegotiatedAudioConfig,
    selectLocalEncodeCodec,
} from '@/modules/audio/types';
import { createAudioFrameMessage, createAudioMessage } from '@/modules/protocol';

const TEST_USER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/** Generates a synthetic voiced speech-like multi-harmonic signal */
function generateVoiceSignal(sampleRate: number, durationSec: number): Float32Array {
    const length = Math.round(sampleRate * durationSec);
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const t = i / sampleRate;
        const envelope = 0.5 + 0.4 * Math.sin(2 * Math.PI * 3 * t);
        out[i] =
            envelope *
            (0.45 * Math.sin(2 * Math.PI * 180 * t) +
                0.28 * Math.sin(2 * Math.PI * 540 * t) +
                0.15 * Math.sin(2 * Math.PI * 1260 * t));
    }
    return out;
}

function computeSnrDb(reference: Float32Array, reconstructed: Float32Array): number {
    const len = Math.min(reference.length, reconstructed.length);
    let signalPower = 0;
    let noisePower = 0;
    for (let i = 0; i < len; i++) {
        const s = reference[i];
        const e = s - reconstructed[i];
        signalPower += s * s;
        noisePower += e * e;
    }
    if (noisePower === 0) return Infinity;
    return 10 * Math.log10(signalPower / noisePower);
}

function createMockWebCodecsEnv(options?: {
    supportFullOpusEncode?: boolean;
    supportMinimalOpusEncode?: boolean;
    supportOpusDecode?: boolean;
    opusBytesPerFrame?: number;
}) {
    const supportFull = options?.supportFullOpusEncode ?? true;
    const supportMinimal = options?.supportMinimalOpusEncode ?? true;
    const supportDecode = options?.supportOpusDecode ?? true;
    const opusBytesPerFrame = options?.opusBytesPerFrame ?? 80; // 32 kbps @ 20ms

    let closedAudioDataCount = 0;
    let createdAudioDataCount = 0;
    const configuredEncoderConfigs: AudioEncoderConfig[] = [];

    class MockAudioData {
        readonly format: AudioSampleFormat;
        readonly sampleRate: number;
        readonly numberOfFrames: number;
        readonly numberOfChannels: number;
        readonly timestamp: number;
        readonly data: Float32Array;
        closed = false;

        constructor(init: AudioDataInit) {
            createdAudioDataCount++;
            this.format = init.format;
            this.sampleRate = init.sampleRate;
            this.numberOfFrames = init.numberOfFrames;
            this.numberOfChannels = init.numberOfChannels;
            this.timestamp = init.timestamp;
            const src = init.data as Float32Array;
            this.data = new Float32Array(src);
        }

        copyTo(dest: BufferSource) {
            if (dest instanceof Float32Array) {
                dest.set(this.data.subarray(0, dest.length));
            }
        }

        close() {
            if (!this.closed) {
                this.closed = true;
                closedAudioDataCount++;
            }
        }
    }

    class MockEncodedAudioChunk {
        readonly type: EncodedAudioChunkType;
        readonly timestamp: number;
        readonly duration: number | null;
        readonly byteLength: number;
        private readonly bytes: Uint8Array;

        constructor(init: EncodedAudioChunkInit) {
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

    class MockAudioEncoder {
        state: CodecState = 'unconfigured';
        encodeQueueSize = 0;
        private readonly outputCb: EncodedAudioChunkOutputCallback;
        private readonly errorCb: WebCodecsErrorCallback;

        constructor(init: AudioEncoderInit) {
            this.outputCb = init.output;
            this.errorCb = init.error;
        }

        static async isConfigSupported(config: AudioEncoderConfig) {
            const hasExtended = Boolean((config as { opus?: unknown }).opus);
            if (hasExtended) {
                return { supported: supportFull, config };
            }
            return { supported: supportMinimal, config };
        }

        configure(config: AudioEncoderConfig) {
            configuredEncoderConfigs.push(config);
            this.state = 'configured';
        }

        encode(data: MockAudioData) {
            if (this.state !== 'configured') {
                this.errorCb(new DOMException('Not configured'));
                return;
            }
            const compressed = new Uint8Array(opusBytesPerFrame);
            compressed.fill(0x5a);
            const durationUs = Math.round((data.numberOfFrames / data.sampleRate) * 1_000_000);
            const chunk = new MockEncodedAudioChunk({
                type: 'key',
                timestamp: data.timestamp,
                duration: durationUs,
                data: compressed,
            });
            this.outputCb(chunk as unknown as EncodedAudioChunk, {});
        }

        close() {
            this.state = 'closed';
        }
    }

    class MockAudioDecoder {
        state: CodecState = 'unconfigured';
        private readonly outputCb: AudioDataOutputCallback;
        private readonly errorCb: WebCodecsErrorCallback;
        private sampleRate = 48000;

        constructor(init: AudioDecoderInit) {
            this.outputCb = init.output;
            this.errorCb = init.error;
        }

        static async isConfigSupported(config: AudioDecoderConfig) {
            return { supported: supportDecode, config };
        }

        configure(config: AudioDecoderConfig) {
            this.sampleRate = config.sampleRate;
            this.state = 'configured';
        }

        decode(chunk: MockEncodedAudioChunk) {
            if (this.state !== 'configured') {
                this.errorCb(new DOMException('Not configured'));
                return;
            }
            const frames = chunk.duration
                ? Math.round((chunk.duration / 1_000_000) * this.sampleRate)
                : 960;
            const decoded = new Float32Array(frames).fill(0.25);
            const audioData = new MockAudioData({
                format: 'f32-planar',
                sampleRate: this.sampleRate,
                numberOfFrames: frames,
                numberOfChannels: 1,
                timestamp: chunk.timestamp,
                data: decoded,
            });
            this.outputCb(audioData as unknown as AudioData);
        }

        close() {
            this.state = 'closed';
        }
    }

    const env: WebCodecsEnv = {
        AudioEncoder: MockAudioEncoder as unknown as typeof AudioEncoder,
        AudioDecoder: MockAudioDecoder as unknown as typeof AudioDecoder,
        AudioData: MockAudioData as unknown as typeof AudioData,
        EncodedAudioChunk: MockEncodedAudioChunk as unknown as typeof EncodedAudioChunk,
    };

    return {
        env,
        getAudioDataCounts: () => ({
            created: createdAudioDataCount,
            closed: closedAudioDataCount,
        }),
        getConfiguredEncoderConfigs: () => configuredEncoderConfigs,
    };
}

describe('IMA-ADPCM codec quality, resilience, and bandwidth savings', () => {
    it('achieves >85% wire bandwidth reduction vs raw 44.1kHz PCM with high signal fidelity', () => {
        const signal48k = generateVoiceSignal(48000, 1.0);
        const frameSize48k = 960; // 20ms @ 48kHz
        const encodedOutputs: EncodedAudioOutput[] = [];
        const decodedChunks: Float32Array[] = [];

        const encoder = new AdpcmImaEncoder({
            codec: 'adpcm-ima',
            sampleRate: 16000,
            channels: 1,
            bitrate: 64000,
            frameDurationMs: 20,
            enableDtx: false,
            onEncoded: (output) => encodedOutputs.push(output),
            onError: (err) => {
                throw err;
            },
        });

        const decoder = new AdpcmImaDecoder({
            codec: 'adpcm-ima',
            sampleRate: 16000,
            channels: 1,
            onDecoded: (samples) => decodedChunks.push(samples),
            onError: (err) => {
                throw err;
            },
        });

        let compressedWireBytes = 0;
        let seq = 0;
        for (let offset = 0; offset + frameSize48k <= signal48k.length; offset += frameSize48k) {
            const slice = signal48k.subarray(offset, offset + frameSize48k);
            encoder.encode(slice, 48000, seq * 20);
            const out = encodedOutputs[encodedOutputs.length - 1];
            const frame: AudioFramePacket = {
                version: AUDIO_PROTOCOL_VERSION,
                codecId: out.codecId,
                flags: out.flags,
                channels: out.channels,
                sequence: seq,
                timestampMs: seq * 20,
                sampleRate: out.sampleRate,
                sampleCount: out.sampleCount,
                payload: out.payload,
            };
            compressedWireBytes += createAudioFrameMessage(TEST_USER_ID, frame).byteLength;
            decoder.decode(frame, false);
            seq++;
        }

        // Baseline: current Pulse 44.1kHz Int16 PCM path (~88,200 B/s + envelope overhead)
        const baselineSamples = float32ToInt16(generateVoiceSignal(44100, 1.0));
        let pcmWireBytes = 0;
        const legacyChunkSamples = 16384;
        for (let i = 0; i < baselineSamples.length; i += legacyChunkSamples) {
            const chunk = baselineSamples.subarray(i, Math.min(i + legacyChunkSamples, baselineSamples.length));
            pcmWireBytes += createAudioMessage(
                TEST_USER_ID,
                new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            ).byteLength;
        }

        const savingsRatio = 1 - compressedWireBytes / pcmWireBytes;
        expect(savingsRatio).toBeGreaterThan(0.85);
        expect(encodedOutputs.length).toBe(50);

        // Compare decoded 16kHz audio against direct 16kHz resampled reference
        const reference16k = resampleFloat32(signal48k, 48000, 16000);
        const reconstructed = new Float32Array(decodedChunks.reduce((acc, c) => acc + c.length, 0));
        let writeOffset = 0;
        for (const chunk of decodedChunks) {
            reconstructed.set(chunk, writeOffset);
            writeOffset += chunk.length;
        }
        const snrDb = computeSnrDb(reference16k, reconstructed);
        expect(snrDb).toBeGreaterThan(20);
    });

    it('keeps every IMA-ADPCM frame independently decodable after dropped frames', () => {
        const signal = generateVoiceSignal(16000, 0.2);
        const int16 = float32ToInt16(signal);
        const state = { stepIndex: 0 };

        const frame1 = encodeAdpcmIma(int16.subarray(0, 320), state);
        // Frame 2 encoded and then "lost" in transit
        encodeAdpcmIma(int16.subarray(320, 640), state);
        const frame3 = encodeAdpcmIma(int16.subarray(640, 960), state);

        // Decode frame 1 and frame 3 directly (skipping frame 2)
        const dec1 = decodeAdpcmIma(frame1, 320);
        const dec3 = decodeAdpcmIma(frame3, 320);
        expect(dec1).not.toBeNull();
        expect(dec3).not.toBeNull();

        const ref3 = int16ToFloat32(int16.subarray(640, 960));
        const snrFrame3 = computeSnrDb(ref3, int16ToFloat32(dec3!));
        expect(snrFrame3).toBeGreaterThan(20);
    });

    it('suppresses silent frames with DTX and marks speech resumption with KEYFRAME', () => {
        const outputs: EncodedAudioOutput[] = [];
        const encoder = new AdpcmImaEncoder({
            codec: 'adpcm-ima',
            sampleRate: 16000,
            channels: 1,
            bitrate: 64000,
            frameDurationMs: 20,
            enableDtx: true,
            onEncoded: (o) => outputs.push(o),
            onError: (err) => {
                throw err;
            },
        });

        const silence = new Float32Array(320);
        // Feed 40 silent frames (800ms) -> hangover (15) + DTX suppression
        for (let i = 0; i < 40; i++) {
            encoder.encode(silence, 16000, i * 20);
        }

        // Far fewer packets emitted than 40 frames, and DTX frames carry 0-byte payload
        expect(outputs.length).toBeLessThan(20);
        const dtxFrames = outputs.filter((o) => (o.flags & AUDIO_FRAME_FLAGS.DTX) !== 0);
        expect(dtxFrames.length).toBeGreaterThan(0);
        expect(dtxFrames[0].payload.byteLength).toBe(0);

        // Resume voice -> first active frame must set KEYFRAME
        const voice = generateVoiceSignal(16000, 0.02);
        encoder.encode(voice, 16000, 1000);
        const resumeFrame = outputs[outputs.length - 1];
        expect((resumeFrame.flags & AUDIO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(true);
        expect(resumeFrame.payload.byteLength).toBeGreaterThan(100);
    });

    it('rejects truncated or invalid-step-index ADPCM payloads safely', () => {
        expect(decodeAdpcmIma(new Uint8Array(2), 320)).toBeNull();
        expect(decodeAdpcmIma(new Uint8Array(10), 320)).toBeNull();

        const badIndex = new Uint8Array(164);
        badIndex[2] = 120; // > 88 max IMA step index
        expect(decodeAdpcmIma(badIndex, 320)).toBeNull();
    });
});

describe('WebCodecs Opus capabilities, fallback selection, and adapter', () => {
    it('detects full Opus VoIP support, minimal Opus fallback, asymmetric support, and no-WebCodecs fallback', async () => {
        const fullMock = createMockWebCodecsEnv({
            supportFullOpusEncode: true,
            supportOpusDecode: true,
        });
        const fullDetected = await detectAudioCapabilities(fullMock.env);
        expect(fullDetected.opusExtendedOptions).toBe(true);
        expect(fullDetected.capabilities.encode).toEqual(['opus', 'adpcm-ima', 'pcm-int16']);
        expect(fullDetected.capabilities.decode).toEqual(['opus', 'adpcm-ima', 'pcm-int16']);

        const minimalMock = createMockWebCodecsEnv({
            supportFullOpusEncode: false,
            supportMinimalOpusEncode: true,
            supportOpusDecode: true,
        });
        const minimalDetected = await detectAudioCapabilities(minimalMock.env);
        expect(minimalDetected.opusExtendedOptions).toBe(false);
        expect(minimalDetected.capabilities.encode).toContain('opus');

        const decodeOnlyMock = createMockWebCodecsEnv({
            supportFullOpusEncode: false,
            supportMinimalOpusEncode: false,
            supportOpusDecode: true,
        });
        const asymmetric = await detectAudioCapabilities(decodeOnlyMock.env);
        expect(asymmetric.capabilities.encode).toEqual(['adpcm-ima', 'pcm-int16']);
        expect(asymmetric.capabilities.decode).toEqual(['opus', 'adpcm-ima', 'pcm-int16']);

        const noWebCodecs = await detectAudioCapabilities({});
        expect(noWebCodecs.capabilities.encode).toEqual(['adpcm-ima', 'pcm-int16']);
        expect(noWebCodecs.capabilities.decode).toEqual(['adpcm-ima', 'pcm-int16']);
    });

    it('selects optimal local encode codec across room negotiation & fallback matrices', () => {
        const opusRoom: NegotiatedAudioConfig = {
            version: 1,
            codec: 'opus',
            commonDecodeCodecs: ['opus', 'adpcm-ima', 'pcm-int16'],
            sampleRate: 48000,
            channels: 1,
            bitrate: 32000,
            frameDurationMs: 20,
            useLegacyPcm: false,
            reason: 'negotiated',
        };
        const decodeOnlyCaps: AudioCapabilities = {
            version: 1,
            encode: ['adpcm-ima', 'pcm-int16'],
            decode: ['opus', 'adpcm-ima', 'pcm-int16'],
            preferredSampleRate: 16000,
            frameDurationMs: 20,
            maxBitrate: 32000,
        };
        expect(selectLocalEncodeCodec(decodeOnlyCaps, opusRoom)).toBe('adpcm-ima');

        const legacyRoom: NegotiatedAudioConfig = {
            ...opusRoom,
            codec: 'pcm-int16',
            commonDecodeCodecs: ['pcm-int16'],
            useLegacyPcm: true,
        };
        const fullCaps: AudioCapabilities = {
            ...decodeOnlyCaps,
            encode: ['opus', 'adpcm-ima', 'pcm-int16'],
        };
        expect(selectLocalEncodeCodec(fullCaps, legacyRoom)).toBe('pcm-int16');

        // Removing failed codec preserves pcm-int16 ultimate fallback
        const withoutOpus = removeCodecFromCapabilities(fullCaps, 'opus', 'both');
        expect(withoutOpus.encode).toEqual(['adpcm-ima', 'pcm-int16']);
        expect(withoutOpus.decode).toEqual(['adpcm-ima', 'pcm-int16']);

        const onlyPcm = removeCodecFromCapabilities(withoutOpus, 'adpcm-ima', 'both');
        expect(onlyPcm.encode).toEqual(['pcm-int16']);
        expect(onlyPcm.decode).toEqual(['pcm-int16']);
        expect(removeCodecFromCapabilities(onlyPcm, 'pcm-int16', 'both').decode).toEqual([
            'pcm-int16',
        ]);
    });

    it('encodes & decodes Opus via WebCodecs with >90% wire reduction and zero AudioData leaks', () => {
        const mock = createMockWebCodecsEnv({ opusBytesPerFrame: 80 });
        const encodedOutputs: EncodedAudioOutput[] = [];
        const decodedFrames: { samples: Float32Array; sampleRate: number }[] = [];
        const onError = vi.fn();

        const encoder = new OpusWebCodecsEncoder({
            codec: 'opus',
            sampleRate: 48000,
            channels: 1,
            bitrate: 32000,
            frameDurationMs: 20,
            useExtendedOpusOptions: true,
            env: mock.env,
            onEncoded: (o) => encodedOutputs.push(o),
            onError,
        });

        const decoder = new OpusWebCodecsDecoder({
            codec: 'opus',
            sampleRate: 48000,
            channels: 1,
            env: mock.env,
            onDecoded: (samples, sampleRate) => decodedFrames.push({ samples, sampleRate }),
            onError,
        });

        // Feed 1 second of 44.1kHz capture frames (50 x 882 samples) to test automatic 44.1k -> 48k resampling
        const input44k = new Float32Array(882).fill(0.2);
        let opusWireBytes = 0;
        for (let i = 0; i < 50; i++) {
            encoder.encode(input44k, 44100, i * 20);
            const out = encodedOutputs[encodedOutputs.length - 1];
            const frame: AudioFramePacket = {
                version: AUDIO_PROTOCOL_VERSION,
                codecId: AUDIO_CODEC_IDS.OPUS,
                flags: out.flags,
                channels: out.channels,
                sequence: i,
                timestampMs: i * 20,
                sampleRate: out.sampleRate,
                sampleCount: out.sampleCount,
                payload: out.payload,
            };
            opusWireBytes += createAudioFrameMessage(TEST_USER_ID, frame).byteLength;
            decoder.decode(frame, i === 0);
        }

        expect(onError).not.toHaveBeenCalled();
        expect(encodedOutputs.length).toBe(50);
        expect(decodedFrames.length).toBe(50);
        expect(decodedFrames[0].sampleRate).toBe(48000);
        expect(decodedFrames[0].samples.length).toBe(960);

        // First packet has KEYFRAME + FEC flags
        expect((encodedOutputs[0].flags & AUDIO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(true);
        expect((encodedOutputs[0].flags & AUDIO_FRAME_FLAGS.FEC) !== 0).toBe(true);
        expect((encodedOutputs[1].flags & AUDIO_FRAME_FLAGS.KEYFRAME) !== 0).toBe(false);

        // Verify >90% wire bandwidth reduction vs 705.6 kbps PCM (~88,200 B/s)
        const pcmBytesPerSecond = 44100 * 2;
        const savings = 1 - opusWireBytes / pcmBytesPerSecond;
        expect(savings).toBeGreaterThan(0.9);

        // Verify every AudioData object created during encode & decode was closed (no resource leaks)
        const counts = mock.getAudioDataCounts();
        expect(counts.created).toBe(100);
        expect(counts.closed).toBe(100);

        encoder.close();
        decoder.close();
    });
});
