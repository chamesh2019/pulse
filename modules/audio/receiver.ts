import { AUDIO_FRAME_FLAGS } from '@/components/constants';
import { WebCodecsEnv } from './capabilities';
import { AudioCodecDecoder, createAudioDecoder } from './codecs';
import { sequenceDelta } from './framing';
import { computeRms, int16ToFloat32 } from './resampler';
import { AudioCodecName, AudioFramePacket, codecIdToName } from './types';

export interface AudioOutputSink {
    scheduleSamples(
        userId: string,
        samples: Float32Array,
        sampleRate: number,
        resetCursor: boolean
    ): void;
    removePeer(userId: string): void;
    resume?(): Promise<void>;
    setSinkId?(deviceId: string): Promise<void>;
    close(): void;
}

export interface PeerReceiverStats {
    activeCodec: AudioCodecName | null;
    rxFrames: number;
    rxBytes: number;
    lostFrames: number;
    concealedFrames: number;
    droppedOutOfOrderFrames: number;
    decodeErrors: number;
}

export interface PeerAudioReceiverOptions {
    userId: string;
    sink: AudioOutputSink;
    onCodecFailure?: (codec: AudioCodecName, error: Error) => void;
    onAudioActivity?: (userId: string, rms: number) => void;
    env?: WebCodecsEnv;
}

const MAX_CONCEAL_FRAMES = 3;
const MAX_CONSECUTIVE_DECODE_ERRORS = 3;
const LEGACY_PCM_SAMPLE_RATE = 44100;

/**
 * Generates a short exponentially decayed concealment frame from the previous
 * decoded frame to prevent audible clicks/pops during minor packet loss.
 */
export function generateConcealmentFrame(
    lastFrame: Float32Array | null,
    sampleCount: number,
    missingIndex: number
): Float32Array {
    const out = new Float32Array(sampleCount);
    if (!lastFrame || lastFrame.length === 0) {
        return out;
    }

    const baseAttenuation = Math.pow(0.55, missingIndex);
    const srcLen = lastFrame.length;
    for (let i = 0; i < sampleCount; i++) {
        // Mirror index smoothly across the previous frame to avoid boundary step artifacts
        const pos = i % (srcLen * 2);
        const srcIdx = pos < srcLen ? srcLen - 1 - pos : pos - srcLen;
        const fade = 1 - (i / sampleCount) * 0.45;
        out[i] = lastFrame[srcIdx] * baseAttenuation * fade;
    }
    return out;
}

export class PeerAudioReceiver {
    private readonly userId: string;
    private readonly sink: AudioOutputSink;
    private readonly onCodecFailure?: (codec: AudioCodecName, error: Error) => void;
    private readonly onAudioActivity?: (userId: string, rms: number) => void;
    private readonly env?: WebCodecsEnv;

    private decoder: AudioCodecDecoder | null = null;
    private activeCodec: AudioCodecName | null = null;
    private activeSampleRate = 0;
    private activeChannels = 0;

    private hasSeq = false;
    private lastSeq = 0;
    private lastDecodedFrame: Float32Array | null = null;
    private consecutiveErrors = 0;
    private reportedFailedCodecs = new Set<AudioCodecName>();

    private rxFrames = 0;
    private rxBytes = 0;
    private lostFrames = 0;
    private concealedFrames = 0;
    private droppedOutOfOrderFrames = 0;
    private decodeErrors = 0;

    constructor(options: PeerAudioReceiverOptions) {
        this.userId = options.userId;
        this.sink = options.sink;
        this.onCodecFailure = options.onCodecFailure;
        this.onAudioActivity = options.onAudioActivity;
        this.env = options.env;
    }

    private ensureDecoder(codecName: AudioCodecName, sampleRate: number, channels: number): boolean {
        if (
            this.decoder &&
            this.activeCodec === codecName &&
            this.activeSampleRate === sampleRate &&
            this.activeChannels === channels
        ) {
            return true;
        }

        this.decoder?.close();
        this.decoder = null;

        try {
            this.decoder = createAudioDecoder({
                codec: codecName,
                sampleRate,
                channels,
                env: this.env,
                onDecoded: (samples, rate, resetCursor) => {
                    this.consecutiveErrors = 0;
                    this.lastDecodedFrame = new Float32Array(samples);
                    this.onAudioActivity?.(this.userId, computeRms(samples));
                    this.sink.scheduleSamples(this.userId, samples, rate, resetCursor);
                },
                onError: (err) => {
                    this.handleDecodeError(codecName, err);
                },
            });
            this.activeCodec = codecName;
            this.activeSampleRate = sampleRate;
            this.activeChannels = channels;
            return true;
        } catch (err) {
            this.handleDecodeError(
                codecName,
                err instanceof Error ? err : new Error(String(err))
            );
            return false;
        }
    }

    private handleDecodeError(codecName: AudioCodecName, err: Error): void {
        this.decodeErrors++;
        this.consecutiveErrors++;

        // Tear down errored decoder so next valid packet can cleanly recreate it
        this.decoder?.close();
        this.decoder = null;

        if (
            this.consecutiveErrors >= MAX_CONSECUTIVE_DECODE_ERRORS &&
            codecName !== 'pcm-int16' &&
            !this.reportedFailedCodecs.has(codecName)
        ) {
            this.reportedFailedCodecs.add(codecName);
            this.onCodecFailure?.(codecName, err);
        }
    }

    receiveFrame(frame: AudioFramePacket, rawByteLength = frame.payload.byteLength): void {
        const codecName = codecIdToName(frame.codecId);
        if (!codecName) {
            this.decodeErrors++;
            return;
        }

        const codecSwitched =
            this.activeCodec !== null &&
            (this.activeCodec !== codecName ||
                this.activeSampleRate !== frame.sampleRate ||
                this.activeChannels !== frame.channels);

        let resetCursor = codecSwitched || !this.hasSeq;
        const isKeyframe = (frame.flags & AUDIO_FRAME_FLAGS.KEYFRAME) !== 0;

        if (this.hasSeq && !codecSwitched) {
            const delta = sequenceDelta(this.lastSeq, frame.sequence);
            if (delta <= 0) {
                this.droppedOutOfOrderFrames++;
                return;
            }

            if (isKeyframe) {
                resetCursor = true;
            } else if (delta > 1) {
                const missing = delta - 1;
                this.lostFrames += missing;

                if (missing <= MAX_CONCEAL_FRAMES) {
                    for (let i = 1; i <= missing; i++) {
                        const concealed = generateConcealmentFrame(
                            this.lastDecodedFrame,
                            frame.sampleCount,
                            i
                        );
                        this.sink.scheduleSamples(this.userId, concealed, frame.sampleRate, false);
                        this.concealedFrames++;
                    }
                } else {
                    // Large discontinuity: jump jitter cursor back to live edge
                    resetCursor = true;
                }
            }
        }

        this.lastSeq = frame.sequence;
        this.hasSeq = true;
        this.rxFrames++;
        this.rxBytes += rawByteLength;

        const isEmptyDtx =
            (frame.flags & AUDIO_FRAME_FLAGS.DTX) !== 0 && frame.payload.byteLength === 0;
        if (isEmptyDtx) {
            const comfort = generateConcealmentFrame(
                this.lastDecodedFrame,
                frame.sampleCount,
                3
            );
            this.lastDecodedFrame = new Float32Array(frame.sampleCount);
            this.sink.scheduleSamples(this.userId, comfort, frame.sampleRate, resetCursor);
            return;
        }

        if (!this.ensureDecoder(codecName, frame.sampleRate, frame.channels)) {
            return;
        }

        this.decoder?.decode(frame, resetCursor);
    }

    receiveLegacyPcm(pcmBytes: Uint8Array): void {
        if (pcmBytes.byteLength < 2) return;
        const sampleCount = Math.floor(pcmBytes.byteLength / 2);
        const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
        const int16 = new Int16Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
            int16[i] = view.getInt16(i * 2, true);
        }
        const floatSamples = int16ToFloat32(int16);
        this.activeCodec = 'pcm-int16';
        this.rxFrames++;
        this.rxBytes += pcmBytes.byteLength;
        this.lastDecodedFrame = floatSamples;
        this.onAudioActivity?.(this.userId, computeRms(floatSamples));
        this.sink.scheduleSamples(this.userId, floatSamples, LEGACY_PCM_SAMPLE_RATE, false);
    }

    getStats(): PeerReceiverStats {
        return {
            activeCodec: this.activeCodec,
            rxFrames: this.rxFrames,
            rxBytes: this.rxBytes,
            lostFrames: this.lostFrames,
            concealedFrames: this.concealedFrames,
            droppedOutOfOrderFrames: this.droppedOutOfOrderFrames,
            decodeErrors: this.decodeErrors,
        };
    }

    close(): void {
        this.decoder?.close();
        this.decoder = null;
        this.lastDecodedFrame = null;
        this.sink.removePeer(this.userId);
    }
}

export class AudioPlaybackManager {
    private readonly peers = new Map<string, PeerAudioReceiver>();
    private readonly sink: AudioOutputSink;
    private readonly onCodecFailure?: (codec: AudioCodecName, error: Error) => void;
    private readonly onPeerAudioActivity?: (userId: string, rms: number) => void;
    private readonly env?: WebCodecsEnv;

    constructor(options: {
        sink: AudioOutputSink;
        onCodecFailure?: (codec: AudioCodecName, error: Error) => void;
        onPeerAudioActivity?: (userId: string, rms: number) => void;
        env?: WebCodecsEnv;
    }) {
        this.sink = options.sink;
        this.onCodecFailure = options.onCodecFailure;
        this.onPeerAudioActivity = options.onPeerAudioActivity;
        this.env = options.env;
    }

    private getOrCreatePeer(userId: string): PeerAudioReceiver {
        let peer = this.peers.get(userId);
        if (!peer) {
            peer = new PeerAudioReceiver({
                userId,
                sink: this.sink,
                onCodecFailure: this.onCodecFailure,
                onAudioActivity: this.onPeerAudioActivity,
                env: this.env,
            });
            this.peers.set(userId, peer);
        }
        return peer;
    }

    receiveFrame(userId: string, frame: AudioFramePacket, rawByteLength?: number): void {
        this.getOrCreatePeer(userId).receiveFrame(frame, rawByteLength);
    }

    receiveLegacyPcm(userId: string, pcmBytes: Uint8Array): void {
        this.getOrCreatePeer(userId).receiveLegacyPcm(pcmBytes);
    }

    prunePeers(activeUserIds: ReadonlySet<string>): void {
        for (const [userId, peer] of this.peers.entries()) {
            if (!activeUserIds.has(userId)) {
                peer.close();
                this.peers.delete(userId);
            }
        }
    }

    getAggregateStats(): {
        rxFrames: number;
        rxBytes: number;
        lostFrames: number;
        concealedFrames: number;
        droppedOutOfOrderFrames: number;
        decodeErrors: number;
    } {
        let rxFrames = 0;
        let rxBytes = 0;
        let lostFrames = 0;
        let concealedFrames = 0;
        let droppedOutOfOrderFrames = 0;
        let decodeErrors = 0;

        for (const peer of this.peers.values()) {
            const s = peer.getStats();
            rxFrames += s.rxFrames;
            rxBytes += s.rxBytes;
            lostFrames += s.lostFrames;
            concealedFrames += s.concealedFrames;
            droppedOutOfOrderFrames += s.droppedOutOfOrderFrames;
            decodeErrors += s.decodeErrors;
        }

        return {
            rxFrames,
            rxBytes,
            lostFrames,
            concealedFrames,
            droppedOutOfOrderFrames,
            decodeErrors,
        };
    }

    async resume(): Promise<void> {
        await this.sink.resume?.();
    }

    async setSinkId(deviceId: string): Promise<void> {
        await this.sink.setSinkId?.(deviceId);
    }

    close(): void {
        for (const peer of this.peers.values()) {
            peer.close();
        }
        this.peers.clear();
        this.sink.close();
    }
}

const TARGET_JITTER_BUFFER_SEC = 0.05; // 50ms target playback buffer
const MAX_JITTER_BUFFER_SEC = 0.18; // 180ms upper bound before resyncing to live edge

type SinkCapableAudioContext = AudioContext & {
    setSinkId?: (sinkId: string) => Promise<void>;
};

export class WebAudioSink implements AudioOutputSink {
    private ctx: AudioContext | null = null;
    private preferredSinkId = '';
    private readonly nextPlayTimeByPeer = new Map<string, number>();

    private ensureContext(): AudioContext | null {
        if (typeof window === 'undefined') return null;
        if (!this.ctx) {
            const AudioContextCtor =
                window.AudioContext ||
                (window as unknown as { webkitAudioContext: typeof AudioContext })
                    .webkitAudioContext;
            if (!AudioContextCtor) return null;
            this.ctx = new AudioContextCtor({ latencyHint: 'interactive' });
            if (this.preferredSinkId) {
                const sinkCtx = this.ctx as SinkCapableAudioContext;
                if (typeof sinkCtx.setSinkId === 'function') {
                    sinkCtx.setSinkId(this.preferredSinkId).catch(() => {});
                }
            }
        }
        if (this.ctx.state === 'suspended') {
            this.ctx.resume().catch(() => {});
        }
        return this.ctx;
    }

    async resume(): Promise<void> {
        const ctx = this.ensureContext();
        if (ctx && ctx.state === 'suspended') {
            await ctx.resume().catch(() => {});
        }
    }

    async setSinkId(deviceId: string): Promise<void> {
        this.preferredSinkId = deviceId;
        const sinkCtx = this.ctx as SinkCapableAudioContext | null;
        if (sinkCtx && typeof sinkCtx.setSinkId === 'function') {
            try {
                await sinkCtx.setSinkId(deviceId);
            } catch {
                // Ignore unsupported or unavailable output devices
            }
        }
    }

    scheduleSamples(
        userId: string,
        samples: Float32Array,
        sampleRate: number,
        resetCursor: boolean
    ): void {
        if (samples.length === 0) return;
        const ctx = this.ensureContext();
        if (!ctx) return;

        const now = ctx.currentTime;
        let startTime = this.nextPlayTimeByPeer.get(userId);

        if (
            resetCursor ||
            startTime === undefined ||
            startTime < now + 0.005 ||
            startTime > now + MAX_JITTER_BUFFER_SEC
        ) {
            startTime = now + TARGET_JITTER_BUFFER_SEC;
        }

        const buffer = ctx.createBuffer(1, samples.length, sampleRate);
        buffer.getChannelData(0).set(samples);

        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        source.start(startTime);

        this.nextPlayTimeByPeer.set(userId, startTime + buffer.duration);
    }

    removePeer(userId: string): void {
        this.nextPlayTimeByPeer.delete(userId);
    }

    close(): void {
        this.nextPlayTimeByPeer.clear();
        if (this.ctx) {
            this.ctx.close().catch(() => {});
            this.ctx = null;
        }
    }
}
