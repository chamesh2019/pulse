import { useEffect, useRef, useState, useCallback } from 'react';
import { AUDIO_PROTOCOL_VERSION } from '@/components/constants';
import {
    detectAudioCapabilities,
    DetectedAudioCapabilities,
    removeCodecFromCapabilities,
} from '@/modules/audio/capabilities';
import { AudioCodecEncoder, createAudioEncoder } from '@/modules/audio/codecs';
import { AudioPlaybackManager, WebAudioSink } from '@/modules/audio/receiver';
import {
    AudioCapabilities,
    AudioCodecName,
    AudioFramePacket,
    AudioStatsSnapshot,
    defaultFallbackAudioConfig,
    NegotiatedAudioConfig,
    PCM_BASELINE_KBPS,
    selectLocalEncodeCodec,
} from '@/modules/audio/types';
import { createAudioFrameMessage, createAudioMessage } from '@/modules/protocol';

interface UseAudioControllerOptions {
    userId: string;
    onSendAudioFrame: (packet: Uint8Array) => boolean;
    onSendLegacyAudio: (packet: Uint8Array) => boolean;
    onCapabilitiesChanged?: (capabilities: AudioCapabilities) => void;
}

const MAX_CONSECUTIVE_ENCODE_ERRORS = 3;

export function useAudioController({
    userId,
    onSendAudioFrame,
    onSendLegacyAudio,
    onCapabilitiesChanged,
}: UseAudioControllerOptions) {
    const [isMuted, setIsMuted] = useState(true);
    const [audioStats, setAudioStats] = useState<AudioStatsSnapshot>(() => {
        const fallback = defaultFallbackAudioConfig();
        return {
            activeCodec: fallback.codec,
            useLegacyPcm: false,
            negotiatedReason: fallback.reason,
            sampleRate: fallback.sampleRate,
            frameDurationMs: fallback.frameDurationMs,
            txKbps: 0,
            rxKbps: 0,
            estimatedSavingsPct: Math.round((1 - fallback.bitrate / 1000 / PCM_BASELINE_KBPS) * 100),
            txFrames: 0,
            rxFrames: 0,
            droppedBackpressureFrames: 0,
            lostFrames: 0,
            concealedFrames: 0,
            droppedOutOfOrderFrames: 0,
            decodeErrors: 0,
        };
    });

    // Refs for callbacks so long-lived audio pipelines never hold stale closures
    const onSendAudioFrameRef = useRef(onSendAudioFrame);
    const onSendLegacyAudioRef = useRef(onSendLegacyAudio);
    const onCapabilitiesChangedRef = useRef(onCapabilitiesChanged);
    useEffect(() => {
        onSendAudioFrameRef.current = onSendAudioFrame;
        onSendLegacyAudioRef.current = onSendLegacyAudio;
        onCapabilitiesChangedRef.current = onCapabilitiesChanged;
    }, [onSendAudioFrame, onSendLegacyAudio, onCapabilitiesChanged]);

    // Capture pipeline refs
    const audioContextRef = useRef<AudioContext | null>(null);
    const workletNodeRef = useRef<AudioWorkletNode | null>(null);
    const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const silentGainRef = useRef<GainNode | null>(null);
    const mediaStreamRef = useRef<MediaStream | null>(null);
    const encoderRef = useRef<AudioCodecEncoder | null>(null);

    // Playback pipeline ref
    const playbackManagerRef = useRef<AudioPlaybackManager | null>(null);

    // Capabilities & negotiated configuration refs
    const detectedCapsPromiseRef = useRef<Promise<DetectedAudioCapabilities> | null>(null);
    const localCapsRef = useRef<AudioCapabilities | null>(null);
    const opusExtendedOptionsRef = useRef(false);
    const roomConfigRef = useRef<NegotiatedAudioConfig>(defaultFallbackAudioConfig());
    const hasReceivedServerConfigRef = useRef(false);
    const activeEncodeCodecRef = useRef<AudioCodecName>('adpcm-ima');

    // Packet sequence & telemetry refs
    const seqRef = useRef(0);
    const sessionStartMsRef = useRef<number>(0);
    const forceNextKeyframeRef = useRef(true);
    const consecutiveEncodeErrorsRef = useRef(0);

    const txFramesRef = useRef(0);
    const txBytesRef = useRef(0);
    const prevTxBytesRef = useRef(0);
    const prevRxBytesRef = useRef(0);
    const droppedBackpressureRef = useRef(0);

    const isMutedRef = useRef(isMuted);
    useEffect(() => {
        isMutedRef.current = isMuted;
    }, [isMuted]);

    const ensureCapabilities = useCallback(async (): Promise<AudioCapabilities> => {
        if (localCapsRef.current) {
            return localCapsRef.current;
        }
        if (!detectedCapsPromiseRef.current) {
            detectedCapsPromiseRef.current = detectAudioCapabilities();
        }
        const detected = await detectedCapsPromiseRef.current;
        if (!localCapsRef.current) {
            localCapsRef.current = detected.capabilities;
            opusExtendedOptionsRef.current = detected.opusExtendedOptions;
            if (!hasReceivedServerConfigRef.current && detected.capabilities.encode.includes('opus')) {
                roomConfigRef.current = {
                    version: AUDIO_PROTOCOL_VERSION,
                    codec: 'opus',
                    commonDecodeCodecs: [...detected.capabilities.decode],
                    sampleRate: 48000,
                    channels: 1,
                    bitrate: 32000,
                    frameDurationMs: 20,
                    useLegacyPcm: false,
                    reason: 'local-default',
                };
                activeEncodeCodecRef.current = 'opus';
            }
        }
        return localCapsRef.current;
    }, []);

    const rebuildEncoder = useCallback(
        (initialOverrideCodec?: AudioCodecName) => {
            const installEncoder = (overrideCodec?: AudioCodecName) => {
                encoderRef.current?.close();
                encoderRef.current = null;

                const config = roomConfigRef.current;
                const localCaps = localCapsRef.current;
                const selectedCodec: AudioCodecName =
                    overrideCodec ??
                    (localCaps ? selectLocalEncodeCodec(localCaps, config) : config.codec);

                activeEncodeCodecRef.current = selectedCodec;
                forceNextKeyframeRef.current = true;
                consecutiveEncodeErrorsRef.current = 0;

                const targetSampleRate =
                    selectedCodec === 'opus'
                        ? 48000
                        : selectedCodec === 'adpcm-ima'
                          ? 16000
                          : config.sampleRate || 44100;

                const initEncoder = (codecToUse: AudioCodecName, rate: number) => {
                    return createAudioEncoder({
                        codec: codecToUse,
                        sampleRate: rate,
                        channels: config.channels || 1,
                        bitrate: config.bitrate || 32000,
                        frameDurationMs: config.frameDurationMs || 20,
                        useExtendedOpusOptions: opusExtendedOptionsRef.current,
                        onEncoded: (output) => {
                            if (isMutedRef.current) return;
                            consecutiveEncodeErrorsRef.current = 0;

                            const currentConfig = roomConfigRef.current;
                            let packet: Uint8Array;
                            let sent: boolean;

                            if (currentConfig.useLegacyPcm) {
                                packet = createAudioMessage(userId, output.payload);
                                sent = onSendLegacyAudioRef.current(packet);
                            } else {
                                const sequence = seqRef.current;
                                seqRef.current = (seqRef.current + 1) & 0xffff;
                                if (sessionStartMsRef.current === 0) {
                                    sessionStartMsRef.current = Date.now();
                                }
                                const timestampMs = (Date.now() - sessionStartMsRef.current) >>> 0;

                                const frame: AudioFramePacket = {
                                    version: AUDIO_PROTOCOL_VERSION,
                                    codecId: output.codecId,
                                    flags: output.flags,
                                    channels: output.channels,
                                    sequence,
                                    timestampMs,
                                    sampleRate: output.sampleRate,
                                    sampleCount: output.sampleCount,
                                    payload: output.payload,
                                };

                                packet = createAudioFrameMessage(userId, frame);
                                sent = onSendAudioFrameRef.current(packet);
                            }

                            if (sent) {
                                txFramesRef.current += 1;
                                txBytesRef.current += packet.byteLength;
                            } else {
                                droppedBackpressureRef.current += 1;
                                forceNextKeyframeRef.current = true;
                            }
                        },
                        onError: (err) => {
                            console.error(`Audio encoder error (${codecToUse}):`, err);
                            consecutiveEncodeErrorsRef.current += 1;
                            if (
                                consecutiveEncodeErrorsRef.current >=
                                    MAX_CONSECUTIVE_ENCODE_ERRORS &&
                                codecToUse !== 'pcm-int16'
                            ) {
                                const currentCaps = localCapsRef.current;
                                if (currentCaps) {
                                    const updated = removeCodecFromCapabilities(
                                        currentCaps,
                                        codecToUse,
                                        'encode'
                                    );
                                    localCapsRef.current = updated;
                                    onCapabilitiesChangedRef.current?.(updated);
                                    const nextCodec = selectLocalEncodeCodec(
                                        updated,
                                        roomConfigRef.current
                                    );
                                    installEncoder(nextCodec);
                                }
                            }
                        },
                    });
                };

                try {
                    encoderRef.current = initEncoder(selectedCodec, targetSampleRate);
                } catch (err) {
                    console.warn(
                        `Failed to initialize ${selectedCodec} encoder, falling back:`,
                        err
                    );
                    const fallbackCodec: AudioCodecName =
                        selectedCodec === 'opus' ? 'adpcm-ima' : 'pcm-int16';
                    const fallbackRate = fallbackCodec === 'adpcm-ima' ? 16000 : 44100;
                    activeEncodeCodecRef.current = fallbackCodec;
                    if (localCapsRef.current && selectedCodec !== 'pcm-int16') {
                        const updated = removeCodecFromCapabilities(
                            localCapsRef.current,
                            selectedCodec,
                            'encode'
                        );
                        localCapsRef.current = updated;
                        onCapabilitiesChangedRef.current?.(updated);
                    }
                    encoderRef.current = initEncoder(fallbackCodec, fallbackRate);
                }
            };

            installEncoder(initialOverrideCodec);
        },
        [userId]
    );

    // Initialize multi-speaker playback manager
    useEffect(() => {
        const sink = new WebAudioSink();
        const manager = new AudioPlaybackManager({
            sink,
            onCodecFailure: (failedCodec, err) => {
                console.warn(
                    `Persistent decode failures for ${failedCodec}, downgrading capabilities:`,
                    err
                );
                if (localCapsRef.current) {
                    const updated = removeCodecFromCapabilities(
                        localCapsRef.current,
                        failedCodec,
                        'decode'
                    );
                    localCapsRef.current = updated;
                    onCapabilitiesChangedRef.current?.(updated);
                }
            },
        });
        playbackManagerRef.current = manager;

        // Pre-probe capabilities in background so handshake is instant
        void ensureCapabilities();

        const resumeOnGesture = () => {
            void manager.resume();
        };
        window.addEventListener('pointerdown', resumeOnGesture, { once: true });
        window.addEventListener('keydown', resumeOnGesture, { once: true });

        return () => {
            window.removeEventListener('pointerdown', resumeOnGesture);
            window.removeEventListener('keydown', resumeOnGesture);
            manager.close();
            playbackManagerRef.current = null;
        };
    }, [ensureCapabilities]);

    // Periodic 1s telemetry snapshot for UI observability
    useEffect(() => {
        const timer = setInterval(() => {
            const config = roomConfigRef.current;
            const txBytes = txBytesRef.current;
            const txDelta = txBytes - prevTxBytesRef.current;
            prevTxBytesRef.current = txBytes;

            const rxStats = playbackManagerRef.current?.getAggregateStats() ?? {
                rxFrames: 0,
                rxBytes: 0,
                lostFrames: 0,
                concealedFrames: 0,
                droppedOutOfOrderFrames: 0,
                decodeErrors: 0,
            };
            const rxDelta = rxStats.rxBytes - prevRxBytesRef.current;
            prevRxBytesRef.current = rxStats.rxBytes;

            const txKbps = Number(((txDelta * 8) / 1000).toFixed(1));
            const rxKbps = Number(((rxDelta * 8) / 1000).toFixed(1));

            const referenceKbps =
                txKbps > 0
                    ? txKbps
                    : config.useLegacyPcm
                      ? PCM_BASELINE_KBPS
                      : config.bitrate / 1000;
            const estimatedSavingsPct = Math.max(
                0,
                Math.min(99, Math.round((1 - referenceKbps / PCM_BASELINE_KBPS) * 100))
            );

            setAudioStats({
                activeCodec: activeEncodeCodecRef.current,
                useLegacyPcm: config.useLegacyPcm,
                negotiatedReason: config.reason,
                sampleRate:
                    activeEncodeCodecRef.current === 'opus'
                        ? 48000
                        : activeEncodeCodecRef.current === 'adpcm-ima'
                          ? 16000
                          : config.sampleRate,
                frameDurationMs: config.frameDurationMs,
                txKbps,
                rxKbps,
                estimatedSavingsPct,
                txFrames: txFramesRef.current,
                rxFrames: rxStats.rxFrames,
                droppedBackpressureFrames: droppedBackpressureRef.current,
                lostFrames: rxStats.lostFrames,
                concealedFrames: rxStats.concealedFrames,
                droppedOutOfOrderFrames: rxStats.droppedOutOfOrderFrames,
                decodeErrors: rxStats.decodeErrors,
            });
        }, 1000);

        return () => clearInterval(timer);
    }, []);

    const applyRoomAudioConfig = useCallback(
        (config: NegotiatedAudioConfig) => {
            hasReceivedServerConfigRef.current = true;
            roomConfigRef.current = config;

            if (localCapsRef.current) {
                activeEncodeCodecRef.current = selectLocalEncodeCodec(localCapsRef.current, config);
            } else {
                activeEncodeCodecRef.current = config.codec;
            }

            // Hot-swap encoder immediately if mic is live
            if (mediaStreamRef.current && !isMutedRef.current) {
                rebuildEncoder();
            }
        },
        [rebuildEncoder]
    );

    const feedAudioFrame = useCallback(
        (senderId: string, frame: AudioFramePacket, rawByteLength?: number) => {
            playbackManagerRef.current?.receiveFrame(senderId, frame, rawByteLength);
        },
        []
    );

    const feedLegacyAudio = useCallback(
        (senderId: string, pcmBytes: Uint8Array) => {
            // If connected to an older worker that never sends AUDIO_CONFIG and we receive legacy PCM,
            // fall back to legacy PCM mode so the remote legacy client can hear us too.
            if (!hasReceivedServerConfigRef.current && !roomConfigRef.current.useLegacyPcm) {
                roomConfigRef.current = {
                    version: AUDIO_PROTOCOL_VERSION,
                    codec: 'pcm-int16',
                    commonDecodeCodecs: ['pcm-int16'],
                    sampleRate: 44100,
                    channels: 1,
                    bitrate: 44100 * 16,
                    frameDurationMs: 20,
                    useLegacyPcm: true,
                    reason: 'legacy-peer-detected',
                };
                if (mediaStreamRef.current && !isMutedRef.current) {
                    rebuildEncoder('pcm-int16');
                }
            }
            playbackManagerRef.current?.receiveLegacyPcm(senderId, pcmBytes);
        },
        [rebuildEncoder]
    );

    const pruneAudioPeers = useCallback((activeUserIds: ReadonlySet<string>) => {
        playbackManagerRef.current?.prunePeers(activeUserIds);
    }, []);

    const stopMicrophone = useCallback(() => {
        if (encoderRef.current) {
            encoderRef.current.close();
            encoderRef.current = null;
        }
        if (workletNodeRef.current) {
            workletNodeRef.current.port.onmessage = null;
            workletNodeRef.current.disconnect();
            workletNodeRef.current = null;
        }
        if (silentGainRef.current) {
            silentGainRef.current.disconnect();
            silentGainRef.current = null;
        }
        if (sourceRef.current) {
            sourceRef.current.disconnect();
            sourceRef.current = null;
        }
        if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach((track) => {
                track.stop();
            });
            mediaStreamRef.current = null;
        }
        if (audioContextRef.current) {
            audioContextRef.current.close().catch(() => {});
            audioContextRef.current = null;
        }
    }, []);

    const startMicrophone = useCallback(async () => {
        try {
            if (mediaStreamRef.current) return;

            await ensureCapabilities();
            await playbackManagerRef.current?.resume();

            const stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    sampleRate: 48000,
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });

            if (isMutedRef.current) {
                stream.getTracks().forEach((track) => track.stop());
                return;
            }

            mediaStreamRef.current = stream;

            const AudioContextClass =
                window.AudioContext ||
                (window as unknown as { webkitAudioContext: typeof AudioContext })
                    .webkitAudioContext;

            let audioContext: AudioContext;
            try {
                audioContext = new AudioContextClass({
                    sampleRate: 48000,
                    latencyHint: 'interactive',
                });
            } catch {
                audioContext = new AudioContextClass({ latencyHint: 'interactive' });
            }
            audioContextRef.current = audioContext;

            if (audioContext.state === 'suspended') {
                await audioContext.resume();
            }

            await audioContext.audioWorklet.addModule('/audio-processor.js');

            const captureSampleRate = audioContext.sampleRate;
            const frameDurationMs = roomConfigRef.current.frameDurationMs || 20;
            const frameSize = Math.max(
                128,
                Math.round((captureSampleRate * frameDurationMs) / 1000)
            );

            rebuildEncoder();

            const source = audioContext.createMediaStreamSource(stream);
            sourceRef.current = source;

            const workletNode = new AudioWorkletNode(audioContext, 'audio-processor', {
                processorOptions: {
                    frameSize,
                },
            });
            workletNodeRef.current = workletNode;

            // Connect through zero-gain node so browsers keep pulling the worklet without local echo
            const silentGain = audioContext.createGain();
            silentGain.gain.value = 0;
            silentGainRef.current = silentGain;

            workletNode.port.onmessage = (event) => {
                if (isMutedRef.current || !encoderRef.current) return;
                const samples = new Float32Array(event.data as ArrayBuffer);
                if (sessionStartMsRef.current === 0) {
                    sessionStartMsRef.current = Date.now();
                }
                const timestampMs = (Date.now() - sessionStartMsRef.current) >>> 0;
                const forceKeyframe = forceNextKeyframeRef.current;
                forceNextKeyframeRef.current = false;
                encoderRef.current.encode(samples, captureSampleRate, timestampMs, forceKeyframe);
            };

            source.connect(workletNode);
            workletNode.connect(silentGain);
            silentGain.connect(audioContext.destination);
        } catch (err) {
            console.error('Microphone error:', err);
            alert('Could not access microphone.');
            setIsMuted(true);
            stopMicrophone();
        }
    }, [ensureCapabilities, rebuildEncoder, stopMicrophone]);

    const toggleMute = useCallback(() => {
        if (isMuted) {
            isMutedRef.current = false;
            setIsMuted(false);
            void startMicrophone();
        } else {
            isMutedRef.current = true;
            setIsMuted(true);
            stopMicrophone();
        }
    }, [isMuted, startMicrophone, stopMicrophone]);

    useEffect(() => {
        return () => {
            stopMicrophone();
        };
    }, [stopMicrophone]);

    return {
        isMuted,
        toggleMute,
        getCapabilities: ensureCapabilities,
        applyRoomAudioConfig,
        feedAudioFrame,
        feedLegacyAudio,
        pruneAudioPeers,
        audioStats,
    };
}
