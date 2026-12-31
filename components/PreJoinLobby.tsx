'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { AudioDeviceOption } from '@/hooks/useAudioDevices';
import { computeRms } from '@/modules/audio/resampler';
import { rmsToMeterLevel } from '@/modules/audio/speakingTracker';

interface PreJoinLobbyProps {
    roomId: string;
    initialUsername: string;
    audioInputs: AudioDeviceOption[];
    audioOutputs: AudioDeviceOption[];
    selectedInputId: string;
    selectedOutputId: string;
    supportsOutputSelection: boolean;
    onSelectInput: (deviceId: string) => void;
    onSelectOutput: (deviceId: string) => void;
    onRefreshDevices: () => Promise<void>;
    onJoin: (options: { username: string; startUnmuted: boolean }) => void;
}

export default function PreJoinLobby({
    roomId,
    initialUsername,
    audioInputs,
    audioOutputs,
    selectedInputId,
    selectedOutputId,
    supportsOutputSelection,
    onSelectInput,
    onSelectOutput,
    onRefreshDevices,
    onJoin,
}: PreJoinLobbyProps) {
    const [displayName, setDisplayName] = useState(initialUsername);
    const [startUnmuted, setStartUnmuted] = useState(false);
    const [isTestingMic, setIsTestingMic] = useState(false);
    const [testLevel, setTestLevel] = useState(0);
    const [micError, setMicError] = useState<string | null>(null);

    const testStreamRef = useRef<MediaStream | null>(null);
    const testCtxRef = useRef<AudioContext | null>(null);
    const testRafRef = useRef<number | null>(null);

    const stopMicTest = useCallback(() => {
        if (testRafRef.current !== null) {
            cancelAnimationFrame(testRafRef.current);
            testRafRef.current = null;
        }
        if (testStreamRef.current) {
            testStreamRef.current.getTracks().forEach((t) => t.stop());
            testStreamRef.current = null;
        }
        if (testCtxRef.current) {
            testCtxRef.current.close().catch(() => {});
            testCtxRef.current = null;
        }
        setIsTestingMic(false);
        setTestLevel(0);
    }, []);

    const startMicTest = useCallback(
        async (deviceIdOverride?: string) => {
            stopMicTest();
            setMicError(null);
            try {
                const targetDeviceId = deviceIdOverride ?? selectedInputId;
                const stream = await navigator.mediaDevices.getUserMedia({
                    audio: targetDeviceId
                        ? { deviceId: { exact: targetDeviceId }, echoCancellation: true, noiseSuppression: true }
                        : { echoCancellation: true, noiseSuppression: true },
                });
                testStreamRef.current = stream;
                setIsTestingMic(true);
                void onRefreshDevices();

                const AudioContextCtor =
                    window.AudioContext ||
                    (window as unknown as { webkitAudioContext: typeof AudioContext })
                        .webkitAudioContext;
                const ctx = new AudioContextCtor({ latencyHint: 'interactive' });
                testCtxRef.current = ctx;

                const source = ctx.createMediaStreamSource(stream);
                const analyser = ctx.createAnalyser();
                analyser.fftSize = 512;
                source.connect(analyser);

                const buf = new Float32Array(analyser.fftSize);
                const tick = () => {
                    if (!testStreamRef.current) return;
                    analyser.getFloatTimeDomainData(buf);
                    const level = rmsToMeterLevel(computeRms(buf));
                    setTestLevel(level);
                    testRafRef.current = requestAnimationFrame(tick);
                };
                testRafRef.current = requestAnimationFrame(tick);
            } catch (err) {
                const msg =
                    err instanceof DOMException && err.name === 'NotAllowedError'
                        ? 'Microphone permission was denied.'
                        : 'Unable to access the selected microphone.';
                setMicError(msg);
                stopMicTest();
            }
        },
        [onRefreshDevices, selectedInputId, stopMicTest]
    );

    useEffect(() => {
        return () => {
            stopMicTest();
        };
    }, [stopMicTest]);

    const handleInputChange = (nextId: string) => {
        onSelectInput(nextId);
        if (isTestingMic) {
            void startMicTest(nextId);
        }
    };

    const handleSubmit = (e: FormEvent) => {
        e.preventDefault();
        const cleaned = displayName.trim();
        if (!cleaned) return;
        stopMicTest();
        onJoin({ username: cleaned, startUnmuted });
    };

    return (
        <main className="min-h-screen w-full bg-black text-white relative flex items-center justify-center p-4 selection:bg-blue-500/30 overflow-y-auto">
            {/* Ambient background */}
            <div className="fixed inset-0 pointer-events-none overflow-hidden">
                <div className="absolute top-[-20%] left-[-10%] w-[65vw] h-[65vw] bg-blue-900/20 rounded-full blur-[120px]" />
                <div className="absolute bottom-[-20%] right-[-10%] w-[55vw] h-[55vw] bg-purple-900/20 rounded-full blur-[120px]" />
            </div>

            <div className="relative z-10 w-full max-w-lg rounded-3xl border border-white/10 bg-neutral-900/70 backdrop-blur-xl shadow-2xl p-6 sm:p-8 space-y-6">
                {/* Brand & Room Header */}
                <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-xl bg-blue-600 flex items-center justify-center shadow-lg shadow-blue-600/20">
                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 2L2 7l10 5 10-5-10-5z" />
                                <path d="M2 17l10 5 10-5" />
                                <path d="M2 12l10 5 10-5" />
                            </svg>
                        </div>
                        <div>
                            <h1 className="text-lg font-bold tracking-tight">Ready to join?</h1>
                            <p className="text-xs text-neutral-400 font-mono">Room • {roomId}</p>
                        </div>
                    </div>

                    <Link
                        href="/"
                        className="text-xs text-neutral-400 hover:text-white px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 transition-colors"
                    >
                        Back
                    </Link>
                </div>

                <form onSubmit={handleSubmit} className="space-y-5">
                    {/* Display Name */}
                    <div>
                        <label className="block text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2">
                            Display Name
                        </label>
                        <input
                            value={displayName}
                            onChange={(e) => setDisplayName(e.target.value)}
                            placeholder="Enter your name"
                            maxLength={64}
                            required
                            autoFocus
                            className="w-full bg-neutral-950/60 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-neutral-600 focus:outline-none focus:border-blue-500/50 focus:ring-1 focus:ring-blue-500/50 transition-all"
                        />
                    </div>

                    {/* Audio Device Check */}
                    <div className="p-4 rounded-2xl bg-neutral-950/50 border border-white/10 space-y-3.5">
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-neutral-300 uppercase tracking-wider">
                                Audio Check
                            </span>
                            <button
                                type="button"
                                onClick={() => (isTestingMic ? stopMicTest() : void startMicTest())}
                                className={`text-xs font-medium px-3 py-1 rounded-full border transition-colors ${
                                    isTestingMic
                                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/30'
                                        : 'bg-white/5 text-neutral-300 border-white/10 hover:bg-white/10'
                                }`}
                            >
                                {isTestingMic ? 'Stop Mic Test' : 'Test Mic'}
                            </button>
                        </div>

                        {/* Live Mic Meter */}
                        <div className="space-y-1">
                            <div className="h-2 w-full rounded-full bg-white/10 overflow-hidden">
                                <div
                                    className="h-full rounded-full bg-gradient-to-r from-emerald-500 via-blue-500 to-purple-500 transition-[width] duration-75"
                                    style={{ width: `${Math.round(testLevel * 100)}%` }}
                                />
                            </div>
                            <p className="text-[11px] text-neutral-500">
                                {micError ? (
                                    <span className="text-red-400">{micError}</span>
                                ) : isTestingMic ? (
                                    'Speak to verify your microphone input level.'
                                ) : (
                                    'Click "Test Mic" to check your audio and load device names.'
                                )}
                            </p>
                        </div>

                        {/* Microphone Selector */}
                        <div>
                            <label className="block text-[11px] text-neutral-400 mb-1">
                                Microphone
                            </label>
                            <select
                                value={selectedInputId}
                                onChange={(e) => handleInputChange(e.target.value)}
                                className="w-full bg-neutral-900 border border-white/10 rounded-xl px-3 py-2 text-xs text-neutral-200 focus:outline-none focus:border-blue-500/50"
                            >
                                <option value="">System Default Microphone</option>
                                {audioInputs.map((d) => (
                                    <option key={d.deviceId} value={d.deviceId}>
                                        {d.label}
                                    </option>
                                ))}
                            </select>
                        </div>

                        {/* Output Speaker Selector (when supported) */}
                        {supportsOutputSelection && audioOutputs.length > 0 && (
                            <div>
                                <label className="block text-[11px] text-neutral-400 mb-1">
                                    Speaker Output
                                </label>
                                <select
                                    value={selectedOutputId}
                                    onChange={(e) => onSelectOutput(e.target.value)}
                                    className="w-full bg-neutral-900 border border-white/10 rounded-xl px-3 py-2 text-xs text-neutral-200 focus:outline-none focus:border-blue-500/50"
                                >
                                    <option value="">System Default Speaker</option>
                                    {audioOutputs.map((d) => (
                                        <option key={d.deviceId} value={d.deviceId}>
                                            {d.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}
                    </div>

                    {/* Initial Mic State */}
                    <label className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl bg-white/5 border border-white/5 cursor-pointer hover:bg-white/10 transition-colors">
                        <div>
                            <div className="text-sm font-medium text-neutral-200">
                                Join with microphone unmuted
                            </div>
                            <div className="text-xs text-neutral-500">
                                Tip: Press <span className="font-mono text-neutral-300">M</span> to toggle mute or hold <span className="font-mono text-neutral-300">Space</span> for Push-to-Talk.
                            </div>
                        </div>
                        <input
                            type="checkbox"
                            checked={startUnmuted}
                            onChange={(e) => setStartUnmuted(e.target.checked)}
                            className="w-4 h-4 accent-blue-600 rounded"
                        />
                    </label>

                    <button
                        type="submit"
                        disabled={!displayName.trim()}
                        className="w-full bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-sm py-3.5 rounded-xl transition-colors shadow-lg shadow-blue-600/25 flex items-center justify-center gap-2"
                    >
                        Join Meeting
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M14 5l7 7m0 0l-7 7m7-7H3" />
                        </svg>
                    </button>
                </form>
            </div>
        </main>
    );
}
