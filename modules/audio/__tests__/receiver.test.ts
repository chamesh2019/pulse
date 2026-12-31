import { describe, expect, it, vi } from 'vitest';
import {
    AUDIO_CODEC_IDS,
    AUDIO_FRAME_FLAGS,
    AUDIO_PROTOCOL_VERSION,
} from '@/components/constants';
import { encodeAdpcmIma } from '@/modules/audio/adpcm';
import {
    AudioOutputSink,
    AudioPlaybackManager,
    PeerAudioReceiver,
} from '@/modules/audio/receiver';
import { float32ToInt16 } from '@/modules/audio/resampler';
import { AudioFramePacket } from '@/modules/audio/types';

function createRecordingSink() {
    const scheduled: {
        userId: string;
        samples: Float32Array;
        sampleRate: number;
        resetCursor: boolean;
    }[] = [];
    const removedPeers: string[] = [];

    const sink: AudioOutputSink = {
        scheduleSamples(userId, samples, sampleRate, resetCursor) {
            scheduled.push({ userId, samples, sampleRate, resetCursor });
        },
        removePeer(userId) {
            removedPeers.push(userId);
        },
        close() {},
    };

    return { sink, scheduled, removedPeers };
}

function makeAdpcmFrame(
    sequence: number,
    amplitude = 0.4,
    flags: number = AUDIO_FRAME_FLAGS.NONE
): AudioFramePacket {
    const pcm = new Float32Array(320);
    for (let i = 0; i < pcm.length; i++) {
        pcm[i] = amplitude * Math.sin((2 * Math.PI * 300 * i) / 16000);
    }
    const payload = encodeAdpcmIma(float32ToInt16(pcm));
    return {
        version: AUDIO_PROTOCOL_VERSION,
        codecId: AUDIO_CODEC_IDS.ADPCM_IMA,
        flags,
        channels: 1,
        sequence,
        timestampMs: sequence * 20,
        sampleRate: 16000,
        sampleCount: 320,
        payload,
    };
}

function makePcmFrame(sequence: number, sampleRate = 44100, sampleCount = 882): AudioFramePacket {
    const payload = new Uint8Array(sampleCount * 2);
    const view = new DataView(payload.buffer);
    for (let i = 0; i < sampleCount; i++) {
        view.setInt16(i * 2, 12000, true);
    }
    return {
        version: AUDIO_PROTOCOL_VERSION,
        codecId: AUDIO_CODEC_IDS.PCM_INT16,
        flags: AUDIO_FRAME_FLAGS.NONE,
        channels: 1,
        sequence,
        timestampMs: sequence * 20,
        sampleRate,
        sampleCount,
        payload,
    };
}

describe('PeerAudioReceiver packet loss, reordering, codec switching, and fallback', () => {
    it('conceals small packet loss gaps (1-3 frames) smoothly and resyncs on large gaps', () => {
        const { sink, scheduled } = createRecordingSink();
        const receiver = new PeerAudioReceiver({ userId: 'peer-a', sink });

        // Seq 0 -> normal
        receiver.receiveFrame(makeAdpcmFrame(0));
        expect(scheduled.length).toBe(1);
        expect(scheduled[0].resetCursor).toBe(true); // First frame initializes cursor

        // Seq 1 lost, Seq 2 arrives -> 1 concealment frame + decoded Seq 2
        receiver.receiveFrame(makeAdpcmFrame(2));
        expect(scheduled.length).toBe(3);
        expect(scheduled[1].resetCursor).toBe(false); // Concealed frame
        expect(scheduled[2].resetCursor).toBe(false); // Decoded frame
        expect(receiver.getStats().lostFrames).toBe(1);
        expect(receiver.getStats().concealedFrames).toBe(1);

        // Seq 3..7 lost (5 frames > max 3 conceal) -> jumps cursor to live edge without spamming PLC
        receiver.receiveFrame(makeAdpcmFrame(8));
        expect(scheduled.length).toBe(4);
        expect(scheduled[3].resetCursor).toBe(true);
        expect(receiver.getStats().lostFrames).toBe(6);
        expect(receiver.getStats().concealedFrames).toBe(1);
    });

    it('discards duplicate and out-of-order packets including across uint16 wrap-around', () => {
        const { sink, scheduled } = createRecordingSink();
        const receiver = new PeerAudioReceiver({ userId: 'peer-a', sink });

        receiver.receiveFrame(makeAdpcmFrame(65535));
        receiver.receiveFrame(makeAdpcmFrame(0)); // Wrapped cleanly -> accepted
        receiver.receiveFrame(makeAdpcmFrame(0)); // Duplicate -> dropped
        receiver.receiveFrame(makeAdpcmFrame(65535)); // Late out-of-order -> dropped

        expect(scheduled.length).toBe(2);
        expect(receiver.getStats().droppedOutOfOrderFrames).toBe(2);
        expect(receiver.getStats().lostFrames).toBe(0);
    });

    it('handles KEYFRAME talkspurt resumption and empty DTX frames without false packet loss', () => {
        const { sink, scheduled } = createRecordingSink();
        const receiver = new PeerAudioReceiver({ userId: 'peer-a', sink });

        receiver.receiveFrame(makeAdpcmFrame(10));
        // Empty DTX frame
        receiver.receiveFrame({
            version: AUDIO_PROTOCOL_VERSION,
            codecId: AUDIO_CODEC_IDS.ADPCM_IMA,
            flags: AUDIO_FRAME_FLAGS.DTX,
            channels: 1,
            sequence: 11,
            timestampMs: 220,
            sampleRate: 16000,
            sampleCount: 320,
            payload: new Uint8Array(0),
        });
        // Talkspurt resumes at seq 25 with KEYFRAME flag -> should resync without counting loss
        receiver.receiveFrame(makeAdpcmFrame(25, 0.5, AUDIO_FRAME_FLAGS.KEYFRAME));

        expect(scheduled.length).toBe(3);
        expect(scheduled[2].resetCursor).toBe(true);
        expect(receiver.getStats().lostFrames).toBe(0);
    });

    it('seamlessly switches decoders mid-stream when sender changes codec', () => {
        const { sink, scheduled } = createRecordingSink();
        const receiver = new PeerAudioReceiver({ userId: 'peer-a', sink });

        receiver.receiveFrame(makeAdpcmFrame(1));
        expect(scheduled[0].sampleRate).toBe(16000);
        expect(receiver.getStats().activeCodec).toBe('adpcm-ima');

        // Sender renegotiates and switches to framed PCM @ 44.1kHz
        receiver.receiveFrame(makePcmFrame(2, 44100, 882));
        expect(scheduled[1].sampleRate).toBe(44100);
        expect(scheduled[1].resetCursor).toBe(true);
        expect(receiver.getStats().activeCodec).toBe('pcm-int16');
    });

    it('triggers onCodecFailure once after repeated decode errors to prompt fallback renegotiation', () => {
        const { sink } = createRecordingSink();
        const onCodecFailure = vi.fn();
        const receiver = new PeerAudioReceiver({
            userId: 'peer-a',
            sink,
            onCodecFailure,
        });

        const corruptFrame = (seq: number): AudioFramePacket => ({
            version: AUDIO_PROTOCOL_VERSION,
            codecId: AUDIO_CODEC_IDS.ADPCM_IMA,
            flags: 0,
            channels: 1,
            sequence: seq,
            timestampMs: seq * 20,
            sampleRate: 16000,
            sampleCount: 320,
            payload: new Uint8Array([0, 0, 255, 0]), // Invalid stepIndex & truncated
        });

        receiver.receiveFrame(corruptFrame(1));
        receiver.receiveFrame(corruptFrame(2));
        expect(onCodecFailure).not.toHaveBeenCalled();

        receiver.receiveFrame(corruptFrame(3));
        expect(onCodecFailure).toHaveBeenCalledTimes(1);
        expect(onCodecFailure.mock.calls[0][0]).toBe('adpcm-ima');

        // Further errors for same codec do not spam renegotiation
        receiver.receiveFrame(corruptFrame(4));
        expect(onCodecFailure).toHaveBeenCalledTimes(1);
    });

    it('mixes multiple peers independently, supports legacy PCM, and prunes departed peers', () => {
        const { sink, scheduled, removedPeers } = createRecordingSink();
        const manager = new AudioPlaybackManager({ sink });

        // Modern peer sending compressed ADPCM
        manager.receiveFrame('modern-peer', makeAdpcmFrame(0), 215);

        // Legacy peer sending unframed Int16LE PCM @ 44.1kHz
        const legacyPcm = new Uint8Array(400);
        const view = new DataView(legacyPcm.buffer);
        for (let i = 0; i < 200; i++) {
            view.setInt16(i * 2, 8000, true);
        }
        manager.receiveLegacyPcm('legacy-peer', legacyPcm);

        expect(scheduled.length).toBe(2);
        expect(scheduled[0].userId).toBe('modern-peer');
        expect(scheduled[0].sampleRate).toBe(16000);
        expect(scheduled[1].userId).toBe('legacy-peer');
        expect(scheduled[1].sampleRate).toBe(44100);

        const stats = manager.getAggregateStats();
        expect(stats.rxFrames).toBe(2);
        expect(stats.rxBytes).toBe(215 + 400);

        manager.prunePeers(new Set(['modern-peer']));
        expect(removedPeers).toEqual(['legacy-peer']);

        manager.close();
    });

    it('reports decoded peer RMS audio activity and forwards setSinkId to the audio output sink', async () => {
        const { sink } = createRecordingSink();
        const setSinkId = vi.fn().mockResolvedValue(undefined);
        sink.setSinkId = setSinkId;

        const activities: Array<{ userId: string; rms: number }> = [];
        const manager = new AudioPlaybackManager({
            sink,
            onPeerAudioActivity: (userId, rms) => {
                activities.push({ userId, rms });
            },
        });

        manager.receiveFrame('speaker-1', makeAdpcmFrame(0, 0.5));
        const legacyPcm = new Uint8Array(200);
        const view = new DataView(legacyPcm.buffer);
        for (let i = 0; i < 100; i++) {
            view.setInt16(i * 2, 10000, true);
        }
        manager.receiveLegacyPcm('speaker-2', legacyPcm);

        expect(activities).toHaveLength(2);
        expect(activities[0].userId).toBe('speaker-1');
        expect(activities[0].rms).toBeGreaterThan(0.1);
        expect(activities[1].userId).toBe('speaker-2');
        expect(activities[1].rms).toBeGreaterThan(0.2);

        await manager.setSinkId('usb-headset-1');
        expect(setSinkId).toHaveBeenCalledWith('usb-headset-1');

        manager.close();
    });
});
