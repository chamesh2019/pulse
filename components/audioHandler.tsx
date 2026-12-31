'use client';

import { SidePanelMode } from '@/app/meeting/[mid]/page';
import { AudioDeviceOption } from '@/hooks/useAudioDevices';
import { ConnectionState } from '@/hooks/useMeetingSocket';
import { AudioStatsSnapshot } from '@/modules/audio/types';
import {
    VIDEO_QUALITY_PROFILES,
    VideoQualityPreset,
    VideoStatsSnapshot,
} from '@/modules/video/types';
import { useState } from 'react';

interface AudioHandlerProps {
    isMuted: boolean;
    isPushToTalkActive?: boolean;
    onToggleMute: () => void;
    isSharing: boolean;
    hasScreenAudio?: boolean;
    shareSystemAudio?: boolean;
    onToggleShareSystemAudio?: (enabled: boolean) => void;
    onStartScreenShare: () => void;
    onStopScreenShare: () => void;
    isConnected: boolean;
    connectionState?: ConnectionState;
    sidePanelMode: SidePanelMode;
    onSetSidePanelMode: (mode: SidePanelMode) => void;
    showSidePanelControls: boolean;
    unreadChatCount?: number;
    audioInputs?: AudioDeviceOption[];
    audioOutputs?: AudioDeviceOption[];
    selectedAudioInputId?: string;
    selectedAudioOutputId?: string;
    supportsOutputSelection?: boolean;
    onSelectAudioInput?: (deviceId: string) => void;
    onSelectAudioOutput?: (deviceId: string) => void;
    localAudioLevel?: number;
    audioStats?: AudioStatsSnapshot;
    videoStats?: VideoStatsSnapshot;
    videoQuality?: VideoQualityPreset;
    onChangeVideoQuality?: (preset: VideoQualityPreset) => void;
}

const QUALITY_ORDER: VideoQualityPreset[] = ['text', 'balance', 'motion', 'low'];

function formatCodecLabel(codec: AudioStatsSnapshot['activeCodec'], useLegacyPcm: boolean): string {
    if (useLegacyPcm) return 'PCM (Legacy)';
    switch (codec) {
        case 'opus':
            return 'Opus (WebCodecs)';
        case 'adpcm-ima':
            return 'IMA-ADPCM';
        case 'pcm-int16':
        default:
            return 'PCM Int16';
    }
}

function formatVideoCodecLabel(stats: VideoStatsSnapshot): string {
    if (stats.mode === 'mse' || stats.codec === 'mse') return 'MSE Fallback';
    return `${stats.codec.toUpperCase()} (WebCodecs)`;
}

export default function AudioHandler({
    isMuted,
    isPushToTalkActive = false,
    onToggleMute,
    isSharing,
    hasScreenAudio = false,
    shareSystemAudio = true,
    onToggleShareSystemAudio,
    onStartScreenShare,
    onStopScreenShare,
    isConnected,
    connectionState = isConnected ? 'connected' : 'disconnected',
    sidePanelMode,
    onSetSidePanelMode,
    showSidePanelControls,
    unreadChatCount = 0,
    audioInputs = [],
    audioOutputs = [],
    selectedAudioInputId = '',
    selectedAudioOutputId = '',
    supportsOutputSelection = false,
    onSelectAudioInput,
    onSelectAudioOutput,
    localAudioLevel = 0,
    audioStats,
    videoStats,
    videoQuality = 'balance',
    onChangeVideoQuality,
}: AudioHandlerProps) {
    const [showSettings, setShowSettings] = useState(false);

    const statusDotClass =
        connectionState === 'connected'
            ? 'bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.6)]'
            : connectionState === 'reconnecting' || connectionState === 'connecting'
              ? 'bg-amber-400 animate-pulse'
              : 'bg-red-500';

    const statusText =
        connectionState === 'connected'
            ? 'LIVE'
            : connectionState === 'reconnecting'
              ? 'RETRY'
              : connectionState === 'connecting'
                ? 'SYNC'
                : 'OFFLINE';

    return (
        <>
            <div className="fixed bottom-4 sm:bottom-6 left-1/2 -translate-x-1/2 max-w-[calc(100vw-1rem)] bg-neutral-900/85 backdrop-blur-xl border border-white/10 p-1.5 sm:p-2 rounded-full flex items-center gap-2 sm:gap-3.5 shadow-2xl z-30">
                {/* Screen Share Button */}
                <button
                    onClick={isSharing ? onStopScreenShare : onStartScreenShare}
                    className={`relative group flex items-center justify-center w-11 h-11 sm:w-12 sm:h-12 rounded-full transition-all duration-300 shrink-0 ${
                        isSharing
                            ? 'bg-red-500 text-white hover:bg-red-600'
                            : 'bg-neutral-800 text-neutral-400 hover:bg-neutral-700 hover:text-white'
                    }`}
                    title={isSharing ? 'Stop Screen Share' : 'Share Screen'}
                    aria-label={isSharing ? 'Stop Screen Share' : 'Share Screen'}
                >
                    {isSharing ? (
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="9" y1="9" x2="15" y2="15"></line><line x1="15" y1="9" x2="9" y2="15"></line></svg>
                    ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3"></path><path d="M8 21h8"></path><path d="M12 17v4"></path><path d="M17 8l5-5"></path><path d="M17 3h5v5"></path></svg>
                    )}
                    {isSharing && hasScreenAudio && (
                        <span
                            className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-emerald-500 border-2 border-neutral-900"
                            title="Sharing tab/system audio"
                        />
                    )}
                </button>

                {/* Mute Button */}
                <button
                    onClick={onToggleMute}
                    className={`relative group flex items-center justify-center w-11 h-11 sm:w-12 sm:h-12 rounded-full transition-all duration-300 shrink-0 ${
                        isMuted
                            ? 'bg-neutral-800 text-neutral-400 hover:bg-neutral-700 hover:text-white'
                            : isPushToTalkActive
                              ? 'bg-emerald-500 text-white shadow-[0_0_20px_rgba(16,185,129,0.6)] scale-105'
                              : 'bg-blue-500 text-white shadow-[0_0_20px_rgba(59,130,246,0.5)] hover:scale-105 active:scale-95'
                    }`}
                    title={
                        isMuted
                            ? 'Unmute (M • Hold Space for Push-to-Talk)'
                            : isPushToTalkActive
                              ? 'Push-to-Talk Active (Release Space to Mute)'
                              : 'Mute (M)'
                    }
                    aria-label={isMuted ? 'Unmute Microphone' : 'Mute Microphone'}
                >
                    {!isMuted && localAudioLevel > 0.08 && (
                        <span
                            className="absolute inset-0 rounded-full border-2 border-white/60 pointer-events-none transition-transform duration-100"
                            style={{ transform: `scale(${1 + localAudioLevel * 0.25})` }}
                        />
                    )}
                    {isMuted ? (
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>
                    ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>
                    )}
                </button>

                {/* Settings Button & Media Telemetry Popover */}
                <div className="relative shrink-0">
                    <button
                        onClick={() => setShowSettings(!showSettings)}
                        className={`group flex items-center justify-center w-11 h-11 sm:w-12 sm:h-12 rounded-full transition-all duration-300 ${
                            showSettings
                                ? 'bg-neutral-700 text-white'
                                : 'bg-neutral-800 text-neutral-400 hover:bg-neutral-700 hover:text-white'
                        }`}
                        title="Media Settings, Devices & Telemetry"
                        aria-label="Media Settings"
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="12" r="3"></circle>
                            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                        </svg>
                    </button>

                    {showSettings && (
                        <div className="absolute bottom-16 left-1/2 -translate-x-1/2 w-[min(20.5rem,calc(100vw-1.5rem))] max-h-[72vh] overflow-y-auto bg-neutral-900/95 backdrop-blur-xl border border-white/10 rounded-2xl p-4 shadow-2xl text-xs space-y-4">
                            {/* Audio Devices & Mic Level */}
                            {(onSelectAudioInput || onSelectAudioOutput) && (
                                <div className="space-y-2.5">
                                    <div className="flex items-center justify-between pb-1.5 border-b border-white/10">
                                        <span className="font-semibold text-white">Audio Devices</span>
                                        <span className="text-[10px] font-mono text-neutral-400">
                                            {isMuted ? (hasScreenAudio ? 'Tab Audio' : 'Muted') : 'Live Mic'}
                                        </span>
                                    </div>

                                    {onSelectAudioInput && (
                                        <div>
                                            <label className="block text-[10px] uppercase tracking-wider text-neutral-400 mb-1">
                                                Microphone
                                            </label>
                                            <select
                                                value={selectedAudioInputId}
                                                onChange={(e) => onSelectAudioInput(e.target.value)}
                                                className="w-full bg-neutral-950 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-blue-500/50"
                                            >
                                                <option value="">System Default Microphone</option>
                                                {audioInputs.map((d) => (
                                                    <option key={d.deviceId} value={d.deviceId}>
                                                        {d.label}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                    )}

                                    {supportsOutputSelection && onSelectAudioOutput && audioOutputs.length > 0 && (
                                        <div>
                                            <label className="block text-[10px] uppercase tracking-wider text-neutral-400 mb-1">
                                                Speaker
                                            </label>
                                            <select
                                                value={selectedAudioOutputId}
                                                onChange={(e) => onSelectAudioOutput(e.target.value)}
                                                className="w-full bg-neutral-950 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-blue-500/50"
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

                                    {/* Live Input Level Bar */}
                                    <div className="space-y-1">
                                        <div className="flex justify-between text-[10px] text-neutral-400">
                                            <span>Input Level</span>
                                            <span className="font-mono">
                                                {Math.round(localAudioLevel * 100)}%
                                            </span>
                                        </div>
                                        <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                                            <div
                                                className="h-full rounded-full bg-gradient-to-r from-emerald-500 via-blue-500 to-purple-500 transition-[width] duration-100"
                                                style={{ width: `${Math.round(localAudioLevel * 100)}%` }}
                                            />
                                        </div>
                                    </div>
                                </div>
                            )}

                            {audioStats && (
                                <div className="pt-2 border-t border-white/10">
                                    <div className="flex items-center justify-between mb-2.5">
                                        <span className="font-semibold text-white">Audio Stream</span>
                                        <span
                                            className={`px-2 py-0.5 rounded-full font-mono text-[10px] ${
                                                audioStats.activeCodec === 'opus'
                                                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                                                    : audioStats.activeCodec === 'adpcm-ima'
                                                      ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                                                      : 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                                            }`}
                                        >
                                            {formatCodecLabel(audioStats.activeCodec, audioStats.useLegacyPcm)}
                                        </span>
                                    </div>

                                    <div className="space-y-1.5 text-neutral-300 font-mono">
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Format</span>
                                            <span>
                                                {(audioStats.sampleRate / 1000).toFixed(1)} kHz • {audioStats.frameDurationMs} ms
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Bandwidth (TX / RX)</span>
                                            <span>
                                                {audioStats.txKbps} / {audioStats.rxKbps} kbps
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Est. Savings vs PCM</span>
                                            <span className="text-emerald-400">
                                                {audioStats.estimatedSavingsPct}%
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Loss / Concealed</span>
                                            <span>
                                                {audioStats.lostFrames} / {audioStats.concealedFrames}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {videoStats && (
                                <div className="pt-2 border-t border-white/10">
                                    <div className="flex items-center justify-between mb-2.5">
                                        <span className="font-semibold text-white">Screen Share</span>
                                        <span
                                            className={`px-2 py-0.5 rounded-full font-mono text-[10px] ${
                                                videoStats.mode === 'webcodecs'
                                                    ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                                                    : 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                                            }`}
                                        >
                                            {formatVideoCodecLabel(videoStats)}
                                        </span>
                                    </div>

                                    {onChangeVideoQuality && (
                                        <div className="grid grid-cols-4 gap-1 mb-2.5 p-1 rounded-xl bg-white/5 border border-white/5">
                                            {QUALITY_ORDER.map((preset) => {
                                                const active = videoQuality === preset;
                                                return (
                                                    <button
                                                        key={preset}
                                                        onClick={() => onChangeVideoQuality(preset)}
                                                        className={`py-1 px-1.5 rounded-lg text-[10px] font-medium transition-all ${
                                                            active
                                                                ? 'bg-blue-600 text-white shadow-sm'
                                                                : 'text-neutral-400 hover:text-white hover:bg-white/5'
                                                        }`}
                                                    >
                                                        {VIDEO_QUALITY_PROFILES[preset].label}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    )}

                                    {onToggleShareSystemAudio && (
                                        <label className="flex items-center justify-between gap-2 mb-3 px-2.5 py-2 rounded-xl bg-white/5 border border-white/5 cursor-pointer hover:bg-white/10 transition-colors">
                                            <span className="text-neutral-200 text-[11px]">
                                                Include tab / system audio
                                            </span>
                                            <div className="flex items-center gap-2">
                                                {hasScreenAudio && (
                                                    <span className="text-[10px] font-mono text-emerald-400">
                                                        Active
                                                    </span>
                                                )}
                                                <input
                                                    type="checkbox"
                                                    checked={shareSystemAudio}
                                                    onChange={(e) =>
                                                        onToggleShareSystemAudio(e.target.checked)
                                                    }
                                                    className="w-3.5 h-3.5 accent-blue-600 rounded"
                                                />
                                            </div>
                                        </label>
                                    )}

                                    <div className="space-y-1.5 text-neutral-300 font-mono">
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Video Channel</span>
                                            <span
                                                className={
                                                    videoStats.usingDedicatedChannel
                                                        ? 'text-emerald-400'
                                                        : 'text-neutral-400'
                                                }
                                            >
                                                {videoStats.usingDedicatedChannel ? 'Isolated /ws' : 'Shared /ws'}
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Video (TX / RX)</span>
                                            <span>
                                                {videoStats.txKbps} / {videoStats.rxKbps} kbps
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-neutral-400">Static Skipped / Drops</span>
                                            <span>
                                                {videoStats.skippedStaticFrames} / {videoStats.droppedBackpressureFrames}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* Keyboard Shortcuts Hint */}
                            <div className="pt-2 border-t border-white/10 flex items-center justify-between text-[10px] text-neutral-500">
                                <span>
                                    <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-neutral-300 font-mono">M</kbd> Mute
                                </span>
                                <span>
                                    Hold <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-neutral-300 font-mono">Space</kbd> Push-to-Talk
                                </span>
                            </div>
                        </div>
                    )}
                </div>

                {/* Leave Meeting Button */}
                <button
                    onClick={() => (window.location.href = '/')}
                    className="group flex items-center justify-center w-11 h-11 sm:w-12 sm:h-12 rounded-full transition-all duration-300 bg-red-800 hover:bg-red-500 text-white shrink-0"
                    title="Leave Meeting"
                    aria-label="Leave Meeting"
                >
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>
                </button>

                {/* Side Panel Toggles (Visible when sharing) */}
                {showSidePanelControls && (
                    <>
                        <div className="w-px h-7 bg-white/10 mx-0.5 shrink-0"></div>
                        <div className="flex bg-neutral-800/50 rounded-full p-1 border border-white/5 shrink-0">
                            <button
                                onClick={() => onSetSidePanelMode('users')}
                                className={`p-2 rounded-full transition-all ${
                                    sidePanelMode === 'users'
                                        ? 'bg-neutral-700 text-white'
                                        : 'text-neutral-400 hover:text-white'
                                }`}
                                title="Participants"
                                aria-label="Show Participants"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>
                            </button>
                            <button
                                onClick={() => onSetSidePanelMode('chat')}
                                className={`relative p-2 rounded-full transition-all ${
                                    sidePanelMode === 'chat'
                                        ? 'bg-neutral-700 text-white'
                                        : 'text-neutral-400 hover:text-white'
                                }`}
                                title="Chat"
                                aria-label="Show Chat"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>
                                {unreadChatCount > 0 && (
                                    <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-blue-500 text-white text-[10px] font-bold flex items-center justify-center shadow-md">
                                        {unreadChatCount > 99 ? '99+' : unreadChatCount}
                                    </span>
                                )}
                            </button>
                        </div>
                    </>
                )}

                {/* Status & Info */}
                <div className="hidden sm:flex flex-col pr-3 pl-1 shrink-0">
                    <span className="text-xs font-semibold text-white">
                        {isPushToTalkActive
                            ? 'PTT Live'
                            : isMuted
                              ? hasScreenAudio
                                ? 'Tab Audio'
                                : 'Muted'
                              : 'Mic On'}
                    </span>
                    <div className="flex items-center gap-1.5">
                        <div className={`h-1.5 w-1.5 rounded-full ${statusDotClass}`}></div>
                        <span className="text-[10px] font-mono text-neutral-400 uppercase tracking-wider">
                            {statusText}
                        </span>
                    </div>
                </div>
            </div>
        </>
    );
}
