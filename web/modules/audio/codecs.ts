import { AUDIO_CODEC_IDS, AUDIO_FRAME_FLAGS } from '@/components/constants';
import { AdpcmEncodeState, decodeAdpcmIma, encodeAdpcmIma } from './adpcm';
import {
    getOpusDecoderConfig,
    getOpusExtendedEncoderConfig,
    getOpusMinimalEncoderConfig,
    WebCodecsEnv,
} from './capabilities';
import {
    computeRms,
    float32ToInt16,
    int16ToFloat32,
    resampleFloat32,
} from './resampler';
import {
    AudioCodecId,
    AudioCodecName,
    AudioFramePacket,
    EncodedAudioOutput,
} from './types';

export interface AudioCodecEncoder {
    readonly codecName: AudioCodecName;
    readonly codecId: AudioCodecId;
    readonly targetSampleRate: number;
    readonly frameDurationMs: number;
    readonly channels: number;
    encode(
        pcmFloat32: Float32Array,
        inputSampleRate: number,
        timestampMs: number,
        forceKeyframe?: boolean
    ): void;
    close(): void;
}

export interface AudioCodecDecoder {
    readonly codecName: AudioCodecName;
    readonly sampleRate: number;
    readonly channels: number;
    decode(frame: AudioFramePacket, resetCursor: boolean): void;
    close(): void;
}

export interface EncoderFactoryOptions {
    codec: AudioCodecName;
    sampleRate: number;
    channels: number;
    bitrate: number;
    frameDurationMs: number;
    useExtendedOpusOptions?: boolean;
    enableDtx?: boolean;
    onEncoded: (output: EncodedAudioOutput) => void;
    onError: (err: Error) => void;
    env?: WebCodecsEnv;
}

export interface DecoderFactoryOptions {
    codec: AudioCodecName;
    sampleRate: number;
    channels: number;
    onDecoded: (samples: Float32Array, sampleRate: number, resetCursor: boolean) => void;
    onError: (err: Error) => void;
    env?: WebCodecsEnv;
}

const ADPCM_SILENCE_RMS_THRESHOLD = 0.0025;
const ADPCM_DTX_HANGOVER_FRAMES = 15; // 300ms @ 20ms frames
const ADPCM_DTX_KEEPALIVE_INTERVAL = 15; // Send 0-byte DTX marker every 300ms
const MAX_OPUS_ENCODER_QUEUE = 8;

function resolveWebCodecsEnv(env?: WebCodecsEnv): WebCodecsEnv {
    if (env) return env;
    return {
        AudioEncoder: typeof globalThis !== 'undefined' ? globalThis.AudioEncoder : undefined,
        AudioDecoder: typeof globalThis !== 'undefined' ? globalThis.AudioDecoder : undefined,
        AudioData: typeof globalThis !== 'undefined' ? globalThis.AudioData : undefined,
        EncodedAudioChunk:
            typeof globalThis !== 'undefined' ? globalThis.EncodedAudioChunk : undefined,
    };
}

function toArrayBufferBackedFloat32(data: Float32Array): Float32Array<ArrayBuffer> {
    if (data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
        return data as Float32Array<ArrayBuffer>;
    }
    const copy = new Float32Array(new ArrayBuffer(data.length * 4));
    copy.set(data);
    return copy;
}

function extractFloat32FromAudioData(audioData: AudioData): Float32Array {
    const frames = audioData.numberOfFrames;
    const output = new Float32Array(new ArrayBuffer(frames * 4));

    try {
        audioData.copyTo(output, {
            planeIndex: 0,
            format: 'f32-planar',
        });
        return output;
    } catch {
        // Fallback for runtimes/mocks that only support native AudioData format
        const format = audioData.format;
        const channels = Math.max(1, audioData.numberOfChannels);
        if (format === 's16' || format === 's16-planar') {
            const count = format === 's16' ? frames * channels : frames;
            const raw = new Int16Array(new ArrayBuffer(count * 2));
            audioData.copyTo(raw, { planeIndex: 0 });
            if (format === 's16' && channels > 1) {
                const mono = new Int16Array(frames);
                for (let i = 0; i < frames; i++) {
                    mono[i] = raw[i * channels];
                }
                return int16ToFloat32(mono);
            }
            return int16ToFloat32(raw);
        }

        const count = format === 'f32' ? frames * channels : frames;
        const raw = new Float32Array(new ArrayBuffer(count * 4));
        audioData.copyTo(raw, { planeIndex: 0 });
        if (format === 'f32' && channels > 1) {
            for (let i = 0; i < frames; i++) {
                output[i] = raw[i * channels];
            }
            return output;
        }
        return raw;
    }
}

export class OpusWebCodecsEncoder implements AudioCodecEncoder {
    readonly codecName: AudioCodecName = 'opus';
    readonly codecId: AudioCodecId = AUDIO_CODEC_IDS.OPUS;
    readonly targetSampleRate: number;
    readonly frameDurationMs: number;
    readonly channels: number;

    private encoder: AudioEncoder | null = null;
    private readonly audioDataCtor: typeof AudioData;
    private readonly useExtendedOpusOptions: boolean;
    private readonly onEncoded: (output: EncodedAudioOutput) => void;
    private readonly onError: (err: Error) => void;
    private pendingKeyframe = true;
    private closed = false;

    constructor(options: EncoderFactoryOptions) {
        const env = resolveWebCodecsEnv(options.env);
        if (!env.AudioEncoder || !env.AudioData) {
            throw new Error('WebCodecs AudioEncoder/AudioData is unavailable');
        }

        this.audioDataCtor = env.AudioData;
        this.targetSampleRate = options.sampleRate || 48000;
        this.frameDurationMs = options.frameDurationMs || 20;
        this.channels = options.channels || 1;
        this.useExtendedOpusOptions = Boolean(options.useExtendedOpusOptions);
        this.onEncoded = options.onEncoded;
        this.onError = options.onError;

        this.encoder = new env.AudioEncoder({
            output: (chunk) => {
                if (this.closed) return;
                const payload = new Uint8Array(chunk.byteLength);
                chunk.copyTo(payload);

                let flags: number = AUDIO_FRAME_FLAGS.NONE;
                if (this.pendingKeyframe) {
                    flags |= AUDIO_FRAME_FLAGS.KEYFRAME;
                    this.pendingKeyframe = false;
                }
                if (payload.byteLength <= 3) {
                    flags |= AUDIO_FRAME_FLAGS.DTX;
                }
                if (this.useExtendedOpusOptions) {
                    flags |= AUDIO_FRAME_FLAGS.FEC;
                }

                const sampleCount =
                    chunk.duration && chunk.duration > 0
                        ? Math.round((chunk.duration / 1_000_000) * this.targetSampleRate)
                        : Math.round((this.frameDurationMs / 1000) * this.targetSampleRate);

                this.onEncoded({
                    codecId: this.codecId,
                    flags,
                    channels: this.channels,
                    sampleRate: this.targetSampleRate,
                    sampleCount,
                    payload,
                });
            },
            error: (err) => {
                this.onError(err instanceof Error ? err : new Error(String(err)));
            },
        });

        const config = this.useExtendedOpusOptions
            ? getOpusExtendedEncoderConfig(
                  this.targetSampleRate,
                  this.channels,
                  options.bitrate,
                  this.frameDurationMs
              )
            : getOpusMinimalEncoderConfig(
                  this.targetSampleRate,
                  this.channels,
                  options.bitrate
              );

        this.encoder.configure(config);
    }

    encode(
        pcmFloat32: Float32Array,
        inputSampleRate: number,
        timestampMs: number,
        forceKeyframe = false
    ): void {
        if (this.closed || !this.encoder || this.encoder.state !== 'configured') {
            return;
        }
        if (this.encoder.encodeQueueSize > MAX_OPUS_ENCODER_QUEUE) {
            return;
        }

        if (forceKeyframe) {
            this.pendingKeyframe = true;
        }

        const resampled = resampleFloat32(pcmFloat32, inputSampleRate, this.targetSampleRate);
        const safeSamples = toArrayBufferBackedFloat32(resampled);

        let audioData: AudioData | null = null;
        try {
            audioData = new this.audioDataCtor({
                format: 'f32',
                sampleRate: this.targetSampleRate,
                numberOfFrames: safeSamples.length,
                numberOfChannels: this.channels,
                timestamp: Math.round(timestampMs * 1000),
                data: safeSamples,
            });
            this.encoder.encode(audioData);
        } catch (err) {
            this.onError(err instanceof Error ? err : new Error(String(err)));
        } finally {
            audioData?.close();
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try {
            if (this.encoder && this.encoder.state !== 'closed') {
                this.encoder.close();
            }
        } catch {
            // Ignore close errors
        }
        this.encoder = null;
    }
}

export class OpusWebCodecsDecoder implements AudioCodecDecoder {
    readonly codecName: AudioCodecName = 'opus';
    readonly sampleRate: number;
    readonly channels: number;

    private decoder: AudioDecoder | null = null;
    private readonly chunkCtor: typeof EncodedAudioChunk;
    private readonly onDecoded: (
        samples: Float32Array,
        sampleRate: number,
        resetCursor: boolean
    ) => void;
    private readonly onError: (err: Error) => void;
    private readonly pendingResets: boolean[] = [];
    private closed = false;

    constructor(options: DecoderFactoryOptions) {
        const env = resolveWebCodecsEnv(options.env);
        if (!env.AudioDecoder || !env.EncodedAudioChunk) {
            throw new Error('WebCodecs AudioDecoder/EncodedAudioChunk is unavailable');
        }

        this.chunkCtor = env.EncodedAudioChunk;
        this.sampleRate = options.sampleRate || 48000;
        this.channels = options.channels || 1;
        this.onDecoded = options.onDecoded;
        this.onError = options.onError;

        this.decoder = new env.AudioDecoder({
            output: (audioData) => {
                try {
                    if (this.closed) return;
                    const resetCursor = this.pendingResets.shift() ?? false;
                    const samples = extractFloat32FromAudioData(audioData);
                    this.onDecoded(samples, audioData.sampleRate || this.sampleRate, resetCursor);
                } finally {
                    audioData.close();
                }
            },
            error: (err) => {
                this.pendingResets.shift();
                this.onError(err instanceof Error ? err : new Error(String(err)));
            },
        });

        this.decoder.configure(getOpusDecoderConfig(this.sampleRate, this.channels));
    }

    decode(frame: AudioFramePacket, resetCursor: boolean): void {
        if (this.closed || !this.decoder || this.decoder.state !== 'configured') {
            this.onError(new Error('Opus decoder is not configured'));
            return;
        }
        if (frame.payload.byteLength === 0) {
            this.onDecoded(new Float32Array(frame.sampleCount), frame.sampleRate, resetCursor);
            return;
        }

        try {
            this.pendingResets.push(resetCursor);
            const durationUs = Math.round((frame.sampleCount / frame.sampleRate) * 1_000_000);
            const chunk = new this.chunkCtor({
                type: 'key',
                timestamp: frame.timestampMs * 1000,
                duration: durationUs,
                data: frame.payload,
            });
            this.decoder.decode(chunk);
        } catch (err) {
            this.pendingResets.pop();
            this.onError(err instanceof Error ? err : new Error(String(err)));
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.pendingResets.length = 0;
        try {
            if (this.decoder && this.decoder.state !== 'closed') {
                this.decoder.close();
            }
        } catch {
            // Ignore close errors
        }
        this.decoder = null;
    }
}

export class AdpcmImaEncoder implements AudioCodecEncoder {
    readonly codecName: AudioCodecName = 'adpcm-ima';
    readonly codecId: AudioCodecId = AUDIO_CODEC_IDS.ADPCM_IMA;
    readonly targetSampleRate: number;
    readonly frameDurationMs: number;
    readonly channels: number;

    private readonly enableDtx: boolean;
    private readonly onEncoded: (output: EncodedAudioOutput) => void;
    private readonly state: AdpcmEncodeState = { stepIndex: 0 };
    private silentFrames = 0;
    private inDtx = false;
    private dtxSkippedFrames = 0;
    private closed = false;

    constructor(options: EncoderFactoryOptions) {
        this.targetSampleRate = options.sampleRate || 16000;
        this.frameDurationMs = options.frameDurationMs || 20;
        this.channels = options.channels || 1;
        this.enableDtx = options.enableDtx ?? true;
        this.onEncoded = options.onEncoded;
    }

    encode(
        pcmFloat32: Float32Array,
        inputSampleRate: number,
        _timestampMs: number,
        forceKeyframe = false
    ): void {
        if (this.closed || pcmFloat32.length === 0) return;

        const resampled = resampleFloat32(pcmFloat32, inputSampleRate, this.targetSampleRate);
        let flags: number = forceKeyframe ? AUDIO_FRAME_FLAGS.KEYFRAME : AUDIO_FRAME_FLAGS.NONE;

        if (this.enableDtx && !forceKeyframe) {
            const rms = computeRms(resampled);
            if (rms < ADPCM_SILENCE_RMS_THRESHOLD) {
                this.silentFrames++;
                if (this.silentFrames >= ADPCM_DTX_HANGOVER_FRAMES) {
                    if (!this.inDtx) {
                        this.inDtx = true;
                        this.dtxSkippedFrames = 0;
                        this.onEncoded({
                            codecId: this.codecId,
                            flags: AUDIO_FRAME_FLAGS.DTX,
                            channels: this.channels,
                            sampleRate: this.targetSampleRate,
                            sampleCount: resampled.length,
                            payload: new Uint8Array(0),
                        });
                        return;
                    }
                    this.dtxSkippedFrames++;
                    if (this.dtxSkippedFrames >= ADPCM_DTX_KEEPALIVE_INTERVAL) {
                        this.dtxSkippedFrames = 0;
                        this.onEncoded({
                            codecId: this.codecId,
                            flags: AUDIO_FRAME_FLAGS.DTX,
                            channels: this.channels,
                            sampleRate: this.targetSampleRate,
                            sampleCount: resampled.length,
                            payload: new Uint8Array(0),
                        });
                    }
                    return;
                }
            } else {
                if (this.inDtx) {
                    flags |= AUDIO_FRAME_FLAGS.KEYFRAME;
                }
                this.silentFrames = 0;
                this.inDtx = false;
                this.dtxSkippedFrames = 0;
            }
        }

        const int16 = float32ToInt16(resampled);
        const payload = encodeAdpcmIma(int16, this.state);

        this.onEncoded({
            codecId: this.codecId,
            flags,
            channels: this.channels,
            sampleRate: this.targetSampleRate,
            sampleCount: int16.length,
            payload,
        });
    }

    close(): void {
        this.closed = true;
    }
}

export class AdpcmImaDecoder implements AudioCodecDecoder {
    readonly codecName: AudioCodecName = 'adpcm-ima';
    readonly sampleRate: number;
    readonly channels: number;

    private readonly onDecoded: (
        samples: Float32Array,
        sampleRate: number,
        resetCursor: boolean
    ) => void;
    private readonly onError: (err: Error) => void;

    constructor(options: DecoderFactoryOptions) {
        this.sampleRate = options.sampleRate || 16000;
        this.channels = options.channels || 1;
        this.onDecoded = options.onDecoded;
        this.onError = options.onError;
    }

    decode(frame: AudioFramePacket, resetCursor: boolean): void {
        const decodedInt16 = decodeAdpcmIma(frame.payload, frame.sampleCount);
        if (!decodedInt16) {
            this.onError(new Error('Corrupt or truncated IMA-ADPCM frame'));
            return;
        }
        this.onDecoded(int16ToFloat32(decodedInt16), frame.sampleRate, resetCursor);
    }

    close(): void {
        // Stateless per frame
    }
}

export class PcmInt16Encoder implements AudioCodecEncoder {
    readonly codecName: AudioCodecName = 'pcm-int16';
    readonly codecId: AudioCodecId = AUDIO_CODEC_IDS.PCM_INT16;
    readonly targetSampleRate: number;
    readonly frameDurationMs: number;
    readonly channels: number;

    private readonly onEncoded: (output: EncodedAudioOutput) => void;
    private closed = false;

    constructor(options: EncoderFactoryOptions) {
        this.targetSampleRate = options.sampleRate || 44100;
        this.frameDurationMs = options.frameDurationMs || 20;
        this.channels = options.channels || 1;
        this.onEncoded = options.onEncoded;
    }

    encode(
        pcmFloat32: Float32Array,
        inputSampleRate: number,
        _timestampMs: number,
        forceKeyframe = false
    ): void {
        if (this.closed || pcmFloat32.length === 0) return;

        const resampled = resampleFloat32(pcmFloat32, inputSampleRate, this.targetSampleRate);
        const int16 = float32ToInt16(resampled);
        const payload = new Uint8Array(int16.byteLength);
        const view = new DataView(payload.buffer);
        for (let i = 0; i < int16.length; i++) {
            view.setInt16(i * 2, int16[i], true);
        }

        this.onEncoded({
            codecId: this.codecId,
            flags: forceKeyframe ? AUDIO_FRAME_FLAGS.KEYFRAME : AUDIO_FRAME_FLAGS.NONE,
            channels: this.channels,
            sampleRate: this.targetSampleRate,
            sampleCount: int16.length,
            payload,
        });
    }

    close(): void {
        this.closed = true;
    }
}

export class PcmInt16Decoder implements AudioCodecDecoder {
    readonly codecName: AudioCodecName = 'pcm-int16';
    readonly sampleRate: number;
    readonly channels: number;

    private readonly onDecoded: (
        samples: Float32Array,
        sampleRate: number,
        resetCursor: boolean
    ) => void;
    private readonly onError: (err: Error) => void;

    constructor(options: DecoderFactoryOptions) {
        this.sampleRate = options.sampleRate || 44100;
        this.channels = options.channels || 1;
        this.onDecoded = options.onDecoded;
        this.onError = options.onError;
    }

    decode(frame: AudioFramePacket, resetCursor: boolean): void {
        if (frame.payload.byteLength < 2 || frame.payload.byteLength % 2 !== 0) {
            this.onError(new Error('Invalid PCM Int16 payload length'));
            return;
        }
        const sampleCount = frame.payload.byteLength / 2;
        const view = new DataView(
            frame.payload.buffer,
            frame.payload.byteOffset,
            frame.payload.byteLength
        );
        const int16 = new Int16Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
            int16[i] = view.getInt16(i * 2, true);
        }
        this.onDecoded(int16ToFloat32(int16), frame.sampleRate, resetCursor);
    }

    close(): void {
        // Stateless
    }
}

export function createAudioEncoder(options: EncoderFactoryOptions): AudioCodecEncoder {
    switch (options.codec) {
        case 'opus':
            return new OpusWebCodecsEncoder(options);
        case 'adpcm-ima':
            return new AdpcmImaEncoder(options);
        case 'pcm-int16':
        default:
            return new PcmInt16Encoder(options);
    }
}

export function createAudioDecoder(options: DecoderFactoryOptions): AudioCodecDecoder {
    switch (options.codec) {
        case 'opus':
            return new OpusWebCodecsDecoder(options);
        case 'adpcm-ima':
            return new AdpcmImaDecoder(options);
        case 'pcm-int16':
        default:
            return new PcmInt16Decoder(options);
    }
}
