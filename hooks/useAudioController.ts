import { useEffect, useRef, useState, useCallback } from 'react';
import { AUDIO_PROTOCOL_VERSION } from '@/components/constants';
import {
    detectAudioCapabilities,
    DetectedAudioCapabilities,
    removeCodecFromCapabilities,
} from '@/modules/audio/capabilities';
import { AudioCodecEncoder, createAudioEncoder } from '@/modules/audio/codecs';
import { AudioPlaybackManager, WebAudioSink } from '@/modules/audio/receiver';
import { computeRms } from '@/modules/audio/resampler';
import { rmsToMeterLevel, SpeakingTracker } from '@/modules/audio/speakingTracker';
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
    audioInputDeviceId?: string;
    audioOutputDeviceId?: string;
    onSendAudioFrame: (packet: Uint8Array) => boolean;
    onSendLegacyAudio: (packet: Uint8Array) => boolean;
    onCapabilitiesChanged?: (capabilities: AudioCapabilities) => void;
    onError?: (message: string) => void;
}

const MAX_CONSECUTIVE_ENCODE_ERRORS = 3;

export function useAudioController({
    userId,
    audioInputDeviceId,
    audioOutputDeviceId,
    onSendAudioFrame,
    onSendLegacyAudio,
    onCapabilitiesChanged,
    onError,
}: UseAudioControllerOptions) {
    const [isMuted, setIsMuted] = useState(true);
    const [hasScreenAudio, setHasScreenAudio] = useState(false);
    const [speakingUserIds, setSpeakingUserIds] = useState<ReadonlySet<string>>(() => new Set());
    const [localAudioLevel, setLocalAudioLevel] = useState(0);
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

    // Refs for callbacks & device preferences so long-lived audio pipelines never hold stale closures
    const onSendAudioFrameRef = useRef(onSendAudioFrame);
    const onSendLegacyAudioRef = useRef(onSendLegacyAudio);
    const onCapabilitiesChangedRef = useRef(onCapabilitiesChanged);
    const onErrorRef = useRef(onError);
    const audioInputDeviceIdRef = useRef(audioInputDeviceId);
    useEffect(() => {
        onSendAudioFrameRef.current = onSendAudioFrame;
        onSendLegacyAudioRef.current = onSendLegacyAudio;
        onCapabilitiesChangedRef.current = onCapabilitiesChanged;
        onErrorRef.current = onError;
        audioInputDeviceIdRef.current = audioInputDeviceId;
    }, [onSendAudioFrame, onSendLegacyAudio, onCapabilitiesChanged, onError, audioInputDeviceId]);

    // Capture & mixing pipeline refs (shared by microphone + optional screen-share audio track)
    const audioContextRef = useRef<AudioContext | null>(null);
    const pipelineReadyPromiseRef = useRef<Promise<AudioContext | null> | null>(null);
    const mixerGainRef = useRef<GainNode | null>(null);
    const workletNodeRef = useRef<AudioWorkletNode | null>(null);
    const silentGainRef = useRef<GainNode | null>(null);
    const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const mediaStreamRef = useRef<MediaStream | null>(null);
    const screenAudioTrackRef = useRef<MediaStreamTrack | null>(null);
    const screenAudioSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const encoderRef = useRef<AudioCodecEncoder | null>(null);

    // Playback pipeline ref
    const playbackManagerRef = useRef<AudioPlaybackManager | null>(null);

    // Speaking activity & meter refs
    const speakingTrackerRef = useRef<SpeakingTracker>(new SpeakingTracker());
    const latestLocalRmsRef = useRef(0);
    const lastDisplayedLevelRef = useRef(0);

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

    const hasActiveCaptureSource = () =>
        !isMutedRef.current || screenAudioTrackRef.current !== null;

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
                            if (isMutedRef.current && screenAudioTrackRef.current === null) return;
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
            onPeerAudioActivity: (peerId, rms) => {
                if (speakingTrackerRef.current.reportLevel(peerId, rms, performance.now())) {
                    setSpeakingUserIds(speakingTrackerRef.current.getSpeakingIds());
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

    // Sync selected audio output device (when browser supports AudioContext.setSinkId)
    useEffect(() => {
        if (audioOutputDeviceId !== undefined) {
            void playbackManagerRef.current?.setSinkId(audioOutputDeviceId);
        }
    }, [audioOutputDeviceId]);

    // Hangover expiry & smooth local mic meter ticker
    useEffect(() => {
        const timer = setInterval(() => {
            const nowMs = performance.now();
            if (speakingTrackerRef.current.pruneExpired(nowMs)) {
                setSpeakingUserIds(speakingTrackerRef.current.getSpeakingIds());
            }

            const activeCapture = !isMutedRef.current || screenAudioTrackRef.current !== null;
            const targetLevel = activeCapture ? rmsToMeterLevel(latestLocalRmsRef.current) : 0;
            // Decay RMS ref between frames so meter drops smoothly on silence
            latestLocalRmsRef.current *= 0.65;
            const rounded = Math.round(targetLevel * 100) / 100;
            if (Math.abs(rounded - lastDisplayedLevelRef.current) >= 0.02 || (rounded === 0 && lastDisplayedLevelRef.current !== 0)) {
                lastDisplayedLevelRef.current = rounded;
                setLocalAudioLevel(rounded);
            }
        }, 120);

        return () => clearInterval(timer);
    }, []);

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

    const teardownCapturePipelineIfIdle = useCallback(() => {
        if (mediaStreamRef.current || screenAudioTrackRef.current) {
            return;
        }
        if (encoderRef.current) {
            encoderRef.current.close();
            encoderRef.current = null;
        }
        if (workletNodeRef.current) {
            workletNodeRef.current.port.onmessage = null;
            workletNodeRef.current.disconnect();
            workletNodeRef.current = null;
        }
        if (mixerGainRef.current) {
            mixerGainRef.current.disconnect();
            mixerGainRef.current = null;
        }
        if (silentGainRef.current) {
            silentGainRef.current.disconnect();
            silentGainRef.current = null;
        }
        if (audioContextRef.current) {
            audioContextRef.current.close().catch(() => {});
            audioContextRef.current = null;
        }
        pipelineReadyPromiseRef.current = null;
        latestLocalRmsRef.current = 0;
        if (speakingTrackerRef.current.clearUser(userId)) {
            setSpeakingUserIds(speakingTrackerRef.current.getSpeakingIds());
        }
    }, [userId]);

    const ensureCapturePipeline = useCallback(async (): Promise<AudioContext | null> => {
        if (audioContextRef.current && mixerGainRef.current && workletNodeRef.current) {
            if (audioContextRef.current.state === 'suspended') {
                await audioContextRef.current.resume().catch(() => {});
            }
            if (!encoderRef.current) {
                rebuildEncoder();
            }
            return audioContextRef.current;
        }

        if (pipelineReadyPromiseRef.current) {
            return pipelineReadyPromiseRef.current;
        }

        const initPromise = (async (): Promise<AudioContext | null> => {
            await ensureCapabilities();
            await playbackManagerRef.current?.resume();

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

            if (audioContext.state === 'suspended') {
                await audioContext.resume();
            }

            await audioContext.audioWorklet.addModule('/audio-processor.js');

            // Bail if both mic and screen audio were stopped while awaiting module load
            if (isMutedRef.current && screenAudioTrackRef.current === null) {
                audioContext.close().catch(() => {});
                return null;
            }

            const captureSampleRate = audioContext.sampleRate;
            const frameDurationMs = roomConfigRef.current.frameDurationMs || 20;
            const frameSize = Math.max(
                128,
                Math.round((captureSampleRate * frameDurationMs) / 1000)
            );

            const mixerGain = audioContext.createGain();
            mixerGain.gain.value = 1;

            const workletNode = new AudioWorkletNode(audioContext, 'audio-processor', {
                processorOptions: {
                    frameSize,
                },
            });

            // Connect through zero-gain node so browsers keep pulling the worklet without local echo
            const silentGain = audioContext.createGain();
            silentGain.gain.value = 0;

            workletNode.port.onmessage = (event) => {
                if ((isMutedRef.current && screenAudioTrackRef.current === null) || !encoderRef.current) {
                    return;
                }
                const samples = new Float32Array(event.data as ArrayBuffer);
                const rms = computeRms(samples);
                latestLocalRmsRef.current = rms;
                if (speakingTrackerRef.current.reportLevel(userId, rms, performance.now())) {
                    setSpeakingUserIds(speakingTrackerRef.current.getSpeakingIds());
                }

                if (sessionStartMsRef.current === 0) {
                    sessionStartMsRef.current = Date.now();
                }
                const timestampMs = (Date.now() - sessionStartMsRef.current) >>> 0;
                const forceKeyframe = forceNextKeyframeRef.current;
                forceNextKeyframeRef.current = false;
                encoderRef.current.encode(samples, captureSampleRate, timestampMs, forceKeyframe);
            };

            mixerGain.connect(workletNode);
            workletNode.connect(silentGain);
            silentGain.connect(audioContext.destination);

            audioContextRef.current = audioContext;
            mixerGainRef.current = mixerGain;
            workletNodeRef.current = workletNode;
            silentGainRef.current = silentGain;

            rebuildEncoder();
            return audioContext;
        })();

        pipelineReadyPromiseRef.current = initPromise;
        try {
            return await initPromise;
        } finally {
            if (pipelineReadyPromiseRef.current === initPromise) {
                pipelineReadyPromiseRef.current = null;
            }
        }
    }, [ensureCapabilities, rebuildEncoder, userId]);

    const applyRoomAudioConfig = useCallback(
        (config: NegotiatedAudioConfig) => {
            hasReceivedServerConfigRef.current = true;
            roomConfigRef.current = config;

            if (localCapsRef.current) {
                activeEncodeCodecRef.current = selectLocalEncodeCodec(localCapsRef.current, config);
            } else {
                activeEncodeCodecRef.current = config.codec;
            }

            // Hot-swap encoder immediately if capture is live
            if (audioContextRef.current && hasActiveCaptureSource()) {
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
                if (audioContextRef.current && hasActiveCaptureSource()) {
                    rebuildEncoder('pcm-int16');
                }
            }
            playbackManagerRef.current?.receiveLegacyPcm(senderId, pcmBytes);
        },
        [rebuildEncoder]
    );

    const pruneAudioPeers = useCallback(
        (activeUserIds: ReadonlySet<string>) => {
            playbackManagerRef.current?.prunePeers(activeUserIds);
            const retained = new Set(activeUserIds);
            if (userId) retained.add(userId);
            if (speakingTrackerRef.current.retainUsers(retained)) {
                setSpeakingUserIds(speakingTrackerRef.current.getSpeakingIds());
            }
        },
        [userId]
    );

    const detachMicrophoneSource = useCallback(() => {
        if (micSourceRef.current) {
            micSourceRef.current.disconnect();
            micSourceRef.current = null;
        }
        if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach((track) => {
                track.stop();
            });
            mediaStreamRef.current = null;
        }
    }, []);

    const stopMicrophone = useCallback(() => {
        detachMicrophoneSource();
        teardownCapturePipelineIfIdle();
    }, [detachMicrophoneSource, teardownCapturePipelineIfIdle]);

    const startMicrophone = useCallback(
        async (overrideDeviceId?: string) => {
            try {
                if (mediaStreamRef.current) return;

                const deviceId = overrideDeviceId ?? audioInputDeviceIdRef.current;
                const baseConstraints: MediaTrackConstraints = {
                    sampleRate: 48000,
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                };

                let stream: MediaStream;
                try {
                    stream = await navigator.mediaDevices.getUserMedia({
                        audio: deviceId
                            ? { ...baseConstraints, deviceId: { exact: deviceId } }
                            : baseConstraints,
                    });
                } catch (err) {
                    // Fallback to system default microphone if saved device is no longer attached
                    if (
                        deviceId &&
                        err instanceof DOMException &&
                        (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')
                    ) {
                        stream = await navigator.mediaDevices.getUserMedia({ audio: baseConstraints });
                    } else {
                        throw err;
                    }
                }

                if (isMutedRef.current) {
                    stream.getTracks().forEach((track) => track.stop());
                    return;
                }

                mediaStreamRef.current = stream;

                const audioContext = await ensureCapturePipeline();
                if (!audioContext || !mixerGainRef.current || isMutedRef.current) {
                    detachMicrophoneSource();
                    teardownCapturePipelineIfIdle();
                    return;
                }

                const source = audioContext.createMediaStreamSource(stream);
                source.connect(mixerGainRef.current);
                micSourceRef.current = source;
                forceNextKeyframeRef.current = true;
            } catch (err) {
                console.error('Microphone error:', err);
                const message =
                    err instanceof DOMException && err.name === 'NotAllowedError'
                        ? 'Microphone permission denied. Please allow microphone access in your browser.'
                        : 'Could not access microphone. Check your audio input device.';
                onErrorRef.current?.(message);
                isMutedRef.current = true;
                setIsMuted(true);
                stopMicrophone();
            }
        },
        [detachMicrophoneSource, ensureCapturePipeline, stopMicrophone, teardownCapturePipelineIfIdle]
    );

    // Hot-swap microphone input device when user changes selection while unmuted
    const prevDeviceIdRef = useRef(audioInputDeviceId);
    useEffect(() => {
        if (prevDeviceIdRef.current === audioInputDeviceId) return;
        prevDeviceIdRef.current = audioInputDeviceId;

        if (!isMutedRef.current && mediaStreamRef.current) {
            detachMicrophoneSource();
            void startMicrophone(audioInputDeviceId);
        }
    }, [audioInputDeviceId, detachMicrophoneSource, startMicrophone]);

    const setScreenAudioTrack = useCallback(
        (track: MediaStreamTrack | null) => {
            if (screenAudioSourceRef.current) {
                screenAudioSourceRef.current.disconnect();
                screenAudioSourceRef.current = null;
            }
            screenAudioTrackRef.current = track;
            setHasScreenAudio(Boolean(track));

            if (!track) {
                teardownCapturePipelineIfIdle();
                return;
            }

            const attach = async () => {
                try {
                    const audioContext = await ensureCapturePipeline();
                    if (
                        !audioContext ||
                        !mixerGainRef.current ||
                        screenAudioTrackRef.current !== track
                    ) {
                        return;
                    }
                    const stream = new MediaStream([track]);
                    const source = audioContext.createMediaStreamSource(stream);
                    source.connect(mixerGainRef.current);
                    screenAudioSourceRef.current = source;
                    forceNextKeyframeRef.current = true;
                } catch (err) {
                    console.warn('Could not attach screen share audio track:', err);
                    onErrorRef.current?.('Screen share audio could not be mixed.');
                }
            };
            void attach();
        },
        [ensureCapturePipeline, teardownCapturePipelineIfIdle]
    );

    const setMuted = useCallback(
        (muted: boolean) => {
            if (muted === isMutedRef.current) return;
            isMutedRef.current = muted;
            setIsMuted(muted);
            if (muted) {
                stopMicrophone();
            } else {
                void startMicrophone();
            }
        },
        [startMicrophone, stopMicrophone]
    );

    const toggleMute = useCallback(() => {
        setMuted(!isMutedRef.current);
    }, [setMuted]);

    useEffect(() => {
        return () => {
            if (screenAudioSourceRef.current) {
                screenAudioSourceRef.current.disconnect();
                screenAudioSourceRef.current = null;
            }
            screenAudioTrackRef.current = null;
            detachMicrophoneSource();
            teardownCapturePipelineIfIdle();
        };
    }, [detachMicrophoneSource, teardownCapturePipelineIfIdle]);

    return {
        isMuted,
        setMuted,
        toggleMute,
        hasScreenAudio,
        setScreenAudioTrack,
        speakingUserIds,
        localAudioLevel,
        getCapabilities: ensureCapabilities,
        applyRoomAudioConfig,
        feedAudioFrame,
        feedLegacyAudio,
        pruneAudioPeers,
        audioStats,
    };
}
