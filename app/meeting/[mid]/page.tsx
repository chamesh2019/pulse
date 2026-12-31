"use client";

export const runtime = 'edge';

import { Suspense, useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import { useParams, useSearchParams } from "next/navigation";
import dynamic from 'next/dynamic';
import { v4 as uuidv4 } from 'uuid';
import { useMeetingSocket } from "@/hooks/useMeetingSocket";
import { useAudioController } from "@/hooks/useAudioController";
import { useAudioDevices } from "@/hooks/useAudioDevices";
import { useScreenShare } from "@/hooks/useScreenShare";
import {
    User,
    createChatTextMessage,
    createChatImageMessage,
    detectImageMimeType,
    ParsedMessage,
} from "@/modules/protocol";
import { AudioCapabilities } from "@/modules/audio/types";
import { VideoCapabilities, VideoFramePacket, VideoTransportMode } from "@/modules/video/types";
import Chat, { ChatMessage } from "@/components/Chat";
import ScreenSharePlayer from "@/components/ScreenSharePlayer";
import PreJoinLobby from "@/components/PreJoinLobby";

const AudioHandler = dynamic(() => import('@/components/audioHandler'), { ssr: false });

export type SidePanelMode = 'users' | 'chat';

interface ToastItem {
    id: number;
    message: string;
    tone: 'info' | 'success' | 'error';
}

function isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable
    );
}

const subscribeToNothing = () => () => {};

function useIsHydrated(): boolean {
    return useSyncExternalStore(
        subscribeToNothing,
        () => true,
        () => false
    );
}

const LOADING_FALLBACK = (
    <main className="h-screen w-full bg-black text-white flex items-center justify-center">
        <div className="w-8 h-8 rounded-full border-2 border-blue-500 border-t-transparent animate-spin" />
    </main>
);

export default function MeetingViewer() {
    const isHydrated = useIsHydrated();
    if (!isHydrated) {
        return LOADING_FALLBACK;
    }
    return (
        <Suspense fallback={LOADING_FALLBACK}>
            <MeetingRoomClient />
        </Suspense>
    );
}

function MeetingRoomClient() {
    const params = useParams();
    const searchParams = useSearchParams();
    const roomId = Array.isArray(params?.mid) ? params.mid[0] : (params?.mid ?? '');
    const urlHostKey = searchParams.get('key');

    // Capture hostKey from Next/vinext router searchParams (already populated during client transitions
    // before window.history.pushState runs) or tab-scoped sessionStorage (set by Home or prior load).
    const [persistedHostKey] = useState<string | null>(() => {
        if (typeof window === 'undefined') return null;
        const fromUrl = urlHostKey ?? new URLSearchParams(window.location.search).get('key');
        if (fromUrl) {
            try {
                sessionStorage.setItem(`pulse:hostKey:${roomId}`, fromUrl);
            } catch {
                // Ignore storage errors
            }
            return fromUrl;
        }
        try {
            return sessionStorage.getItem(`pulse:hostKey:${roomId}`);
        } catch {
            return null;
        }
    });

    const hostKey = persistedHostKey ?? urlHostKey;

    const [currentUserId] = useState<string>(() => {
        if (typeof window !== 'undefined') {
            let id = localStorage.getItem('userID');
            if (!id) {
                id = uuidv4();
                localStorage.setItem('userID', id);
            }
            return id;
        }
        return "";
    });

    const [username, setUsername] = useState<string>(() => {
        if (typeof window === 'undefined') return '';
        return localStorage.getItem('username') ?? '';
    });

    // Skip pre-join lobby when arriving directly from the home page or hosting with a saved name;
    // direct invite-link visitors see the Pre-Join Lobby to set their name & check devices first.
    const [hasEnteredRoom, setHasEnteredRoom] = useState<boolean>(() => {
        if (typeof window === 'undefined') return false;
        const storedName = (localStorage.getItem('username') ?? '').trim();
        if (!storedName) return false;

        if (persistedHostKey) return true;

        try {
            const handoffKey = `pulse:enteredFromHome:${roomId}`;
            if (sessionStorage.getItem(handoffKey) === '1') {
                sessionStorage.removeItem(handoffKey);
                return true;
            }
        } catch {
            // Ignore storage errors
        }
        return false;
    });

    const [participants, setParticipants] = useState<User[]>([]);
    const participantsRef = useRef<User[]>([]);
    useEffect(() => {
        participantsRef.current = participants;
    }, [participants]);

    const [time, setTime] = useState<Date>(() => new Date());

    const [sharingUserId, setSharingUserId] = useState<string | null>(null);
    const [screenShareMode, setScreenShareMode] = useState<VideoTransportMode>('webcodecs');
    const [screenShareMimeType, setScreenShareMimeType] = useState<string>('video/webm; codecs="vp9"');
    const screenShareInputRef = useRef<((data: Uint8Array) => void) | null>(null);
    const pendingMseChunksRef = useRef<Uint8Array[]>([]);
    const screenShareFrameInputRef = useRef<((frame: VideoFrame) => void) | null>(null);
    const screenShareClearCanvasRef = useRef<(() => void) | null>(null);

    const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
    const [sidePanelMode, setSidePanelMode] = useState<SidePanelMode>('users');
    const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
    const [unreadChatCount, setUnreadChatCount] = useState(0);
    const [copiedInvite, setCopiedInvite] = useState(false);
    const [isPushToTalkActive, setIsPushToTalkActive] = useState(false);
    const [toasts, setToasts] = useState<ToastItem[]>([]);

    const createdBlobUrlsRef = useRef<Set<string>>(new Set());
    const toastIdRef = useRef(0);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Track whether the chat panel is currently visible to the user (desktop sidebar or mobile drawer)
    const isMobileViewportRef = useRef(false);
    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return;
        const mq = window.matchMedia('(max-width: 767px)');
        const update = () => {
            isMobileViewportRef.current = mq.matches;
        };
        update();
        mq.addEventListener('change', update);
        return () => mq.removeEventListener('change', update);
    }, []);

    const isChatVisibleRef = useRef(true);
    useEffect(() => {
        const panelShowsChat = !sharingUserId || sidePanelMode === 'chat';
        isChatVisibleRef.current = isMobileViewportRef.current
            ? mobileDrawerOpen && panelShowsChat
            : panelShowsChat;
    }, [sharingUserId, sidePanelMode, mobileDrawerOpen]);

    // Persist host key to tab-scoped sessionStorage and strip ?key=... from the visible browser URL bar
    // only after the key is safely captured in state so copying the address bar never leaks the host key.
    useEffect(() => {
        if (typeof window === 'undefined' || !hostKey) return;
        try {
            sessionStorage.setItem(`pulse:hostKey:${roomId}`, hostKey);
        } catch {
            // Ignore storage errors
        }
        if (!persistedHostKey) return;
        const url = new URL(window.location.href);
        if (url.searchParams.has('key')) {
            url.searchParams.delete('key');
            const cleanUrl = `${url.pathname}${url.search}${url.hash}`;
            window.history.replaceState(null, '', cleanUrl);
        }
    }, [hostKey, persistedHostKey, roomId]);

    const pushToast = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
        const id = ++toastIdRef.current;
        setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
        setTimeout(() => {
            setToasts((prev) => prev.filter((t) => t.id !== id));
        }, 4000);
    }, []);

    const createTrackedImageBlobUrl = useCallback((data: Uint8Array) => {
        const mimeType = detectImageMimeType(data);
        const blob = new Blob([new Uint8Array(data)], { type: mimeType });
        const url = URL.createObjectURL(blob);
        createdBlobUrlsRef.current.add(url);
        return url;
    }, []);

    useEffect(() => {
        const urls = createdBlobUrlsRef.current;
        return () => {
            for (const url of urls) {
                URL.revokeObjectURL(url);
            }
            urls.clear();
            if (copyTimerRef.current) {
                clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    // --- Audio Device Selection ---
    const {
        inputs: audioInputs,
        outputs: audioOutputs,
        selectedInputId: selectedAudioInputId,
        selectedOutputId: selectedAudioOutputId,
        supportsOutputSelection,
        selectInputDevice,
        selectOutputDevice,
        refreshDevices,
    } = useAudioDevices();

    // --- Refs for sending data via Socket & cross-hook coordination ---
    const sendSocketMessageRef = useRef<((data: Uint8Array) => boolean) | null>(null);
    const sendAudioSocketMessageRef = useRef<((data: Uint8Array) => boolean) | null>(null);
    const sendVideoSocketMessageRef = useRef<((data: Uint8Array, isKeyframe?: boolean, reliable?: boolean) => boolean) | null>(null);
    const sendAudioCapabilitiesRef = useRef<((caps: AudioCapabilities) => void) | null>(null);
    const sendVideoCapabilitiesRef = useRef<((caps: VideoCapabilities) => void) | null>(null);
    const sendVideoKeyframeRequestRef = useRef<(() => void) | null>(null);
    const feedIncomingVideoFrameRef = useRef<((frame: VideoFramePacket, rawByteLength?: number) => void) | null>(null);
    const resetVideoReceiverRef = useRef<(() => void) | null>(null);
    const stopLocalShareRef = useRef<((opts?: { notifyServer?: boolean }) => void) | null>(null);
    const reannounceShareRef = useRef<(() => void) | null>(null);
    const isLocalSharingRef = useRef(false);
    const isVideoChannelConnectedRef = useRef(false);
    const getVideoBufferedAmountRef = useRef<() => number>(() => 0);

    // --- Callbacks for Hooks ---

    const onSendAudioPacket = useCallback((packet: Uint8Array): boolean => {
        if (sendAudioSocketMessageRef.current) {
            return sendAudioSocketMessageRef.current(packet);
        }
        return false;
    }, []);

    const onCapabilitiesChanged = useCallback((capabilities: AudioCapabilities) => {
        sendAudioCapabilitiesRef.current?.(capabilities);
    }, []);

    const onSendControlPacket = useCallback((packet: Uint8Array): boolean => {
        if (sendSocketMessageRef.current) {
            return sendSocketMessageRef.current(packet);
        }
        return false;
    }, []);

    const onSendVideoPacket = useCallback((packet: Uint8Array, isKeyframe = false, reliable = false): boolean => {
        if (sendVideoSocketMessageRef.current) {
            return sendVideoSocketMessageRef.current(packet, isKeyframe, reliable);
        }
        return false;
    }, []);

    const onVideoCapabilitiesChanged = useCallback((capabilities: VideoCapabilities) => {
        sendVideoCapabilitiesRef.current?.(capabilities);
    }, []);

    const onRequestVideoKeyframe = useCallback(() => {
        sendVideoKeyframeRequestRef.current?.();
    }, []);

    const onLocalShareStart = useCallback(
        (mode: VideoTransportMode, mimeType: string) => {
            pendingMseChunksRef.current.length = 0;
            setScreenShareMode(mode);
            setScreenShareMimeType(mimeType);
            setSharingUserId(currentUserId);
        },
        [currentUserId]
    );

    const onLocalShareStop = useCallback(() => {
        pendingMseChunksRef.current.length = 0;
        setSharingUserId((curr) => (curr === currentUserId ? null : curr));
    }, [currentUserId]);

    const onLocalMseChunk = useCallback((chunk: Uint8Array) => {
        if (screenShareInputRef.current) {
            screenShareInputRef.current(chunk);
        } else {
            pendingMseChunksRef.current.push(chunk);
        }
    }, []);

    const onRenderVideoFrame = useCallback((frame: VideoFrame) => {
        if (screenShareFrameInputRef.current) {
            screenShareFrameInputRef.current(frame);
        } else {
            frame.close();
        }
    }, []);

    const onClearVideoCanvas = useCallback(() => {
        screenShareClearCanvasRef.current?.();
    }, []);

    const handleUserListUpdate = useCallback((users: User[]) => {
        setParticipants(users);
    }, []);

    const handleScreenDataIncoming = useCallback((userId: string, data: Uint8Array) => {
        if (data.byteLength === 0) {
            pendingMseChunksRef.current.length = 0;
            setSharingUserId((current) => (current === userId ? null : current));
            resetVideoReceiverRef.current?.();
            return;
        }

        setScreenShareMode('mse');
        setSharingUserId((current) => (current === userId ? current : userId));

        if (screenShareInputRef.current) {
            screenShareInputRef.current(data);
        } else {
            pendingMseChunksRef.current.push(data);
        }
    }, []);

    const handleScreenShareStartIncoming = useCallback(
        (userId: string, mimeType: string) => {
            // Single-sharer arbitration: if we were sharing and another peer starts, yield cleanly
            if (isLocalSharingRef.current && userId !== currentUserId) {
                stopLocalShareRef.current?.({ notifyServer: false });
                const sharerName =
                    participantsRef.current.find((p) => p.id === userId)?.name || 'Another participant';
                pushToast(`${sharerName} started sharing their screen.`, 'info');
            }

            pendingMseChunksRef.current.length = 0;
            resetVideoReceiverRef.current?.();
            setSharingUserId(userId);
            if (mimeType.startsWith('webcodecs:')) {
                setScreenShareMode('webcodecs');
            } else {
                setScreenShareMode('mse');
                setScreenShareMimeType(mimeType);
            }
        },
        [currentUserId, pushToast]
    );

    const handleVideoFrameIncoming = useCallback(
        (userId: string, frame: VideoFramePacket, rawByteLength: number) => {
            setScreenShareMode('webcodecs');
            setSharingUserId((current) => (current === userId ? current : userId));
            feedIncomingVideoFrameRef.current?.(frame, rawByteLength);
        },
        []
    );

    const handleChatDataIncoming = useCallback(
        (msg: ParsedMessage & { type: 'CHAT' }) => {
            const isSelf = msg.userId === currentUserId;
            const senderName =
                participantsRef.current.find((p) => p.id === msg.userId)?.name || 'Unknown';
            setChatMessages((prev) => [
                ...prev,
                {
                    senderId: msg.userId,
                    senderName,
                    subType: msg.subType,
                    text: msg.subType === 'TEXT' ? msg.text : undefined,
                    image: msg.subType === 'IMAGE' ? msg.image : undefined,
                    imageUrl:
                        msg.subType === 'IMAGE'
                            ? createTrackedImageBlobUrl(msg.image)
                            : undefined,
                    timestamp: msg.timestamp,
                    isSelf,
                },
            ]);
            if (!isSelf && !isChatVisibleRef.current) {
                setUnreadChatCount((c) => c + 1);
            }
        },
        [createTrackedImageBlobUrl, currentUserId]
    );

    const handleAudioError = useCallback(
        (message: string) => {
            pushToast(message, 'error');
        },
        [pushToast]
    );

    const handleReconnected = useCallback(() => {
        pushToast('Reconnected to meeting.', 'success');
        reannounceShareRef.current?.();
    }, [pushToast]);

    // --- Hooks ---

    const {
        isMuted,
        setMuted,
        toggleMute,
        hasScreenAudio,
        setScreenAudioTrack,
        speakingUserIds,
        localAudioLevel,
        getCapabilities,
        applyRoomAudioConfig,
        feedAudioFrame,
        feedLegacyAudio,
        pruneAudioPeers,
        audioStats,
    } = useAudioController({
        userId: currentUserId,
        audioInputDeviceId: selectedAudioInputId,
        audioOutputDeviceId: selectedAudioOutputId,
        onSendAudioFrame: onSendAudioPacket,
        onSendLegacyAudio: onSendAudioPacket,
        onCapabilitiesChanged,
        onError: handleAudioError,
    });

    // Refresh audio device labels after unmuting grants microphone permission
    useEffect(() => {
        if (!isMuted) {
            void refreshDevices();
        }
    }, [isMuted, refreshDevices]);

    const handleUserListUpdateWithAudioCleanup = useCallback(
        (users: User[]) => {
            handleUserListUpdate(users);
            pruneAudioPeers(new Set(users.map((u) => u.id)));
        },
        [handleUserListUpdate, pruneAudioPeers]
    );

    const getIsVideoChannelConnected = useCallback(() => isVideoChannelConnectedRef.current, []);
    const getVideoBufferedAmountCb = useCallback(() => getVideoBufferedAmountRef.current(), []);

    const {
        isSharing,
        startScreenShare,
        stopScreenShare,
        reannounceScreenShare,
        videoQuality,
        setVideoQuality,
        shareSystemAudio,
        setShareSystemAudio,
        getVideoCapabilities,
        applyRoomVideoConfig,
        handleKeyframeRequest,
        feedIncomingVideoFrame,
        resetVideoReceiver,
        videoStats,
    } = useScreenShare({
        userId: currentUserId,
        getIsVideoChannelConnected,
        getVideoBufferedAmount: getVideoBufferedAmountCb,
        onSendControl: onSendControlPacket,
        onSendVideo: onSendVideoPacket,
        onVideoCapabilitiesChanged,
        onRequestKeyframe: onRequestVideoKeyframe,
        onLocalShareStart,
        onLocalShareStop,
        onLocalMseChunk,
        onRenderFrame: onRenderVideoFrame,
        onClearCanvas: onClearVideoCanvas,
        onScreenAudioTrack: setScreenAudioTrack,
        onError: handleAudioError,
    });

    const {
        sendMessage,
        sendAudioMessage,
        sendVideoMessage,
        getVideoBufferedAmount,
        sendAudioCapabilities,
        sendVideoCapabilities,
        sendVideoKeyframeRequest,
        isConnected,
        connectionState,
        reconnectAttempt,
        maxReconnectAttempts,
        reconnectNow,
        isVideoChannelConnected,
        connectionError,
    } = useMeetingSocket({
        roomId,
        userId: currentUserId,
        username: username || 'Guest',
        hostKey,
        enabled: hasEnteredRoom,
        getAudioCapabilities: getCapabilities,
        getVideoCapabilities,
        onUserListUpdate: handleUserListUpdateWithAudioCleanup,
        onAudioData: feedLegacyAudio,
        onAudioFrame: feedAudioFrame,
        onAudioConfig: applyRoomAudioConfig,
        onVideoFrame: handleVideoFrameIncoming,
        onVideoConfig: applyRoomVideoConfig,
        onVideoKeyframeRequest: handleKeyframeRequest,
        onScreenData: handleScreenDataIncoming,
        onScreenShareStart: handleScreenShareStartIncoming,
        onChatData: handleChatDataIncoming,
        onReconnected: handleReconnected,
    });

    // Update refs
    useEffect(() => {
        sendSocketMessageRef.current = sendMessage;
        sendAudioSocketMessageRef.current = sendAudioMessage;
        sendVideoSocketMessageRef.current = sendVideoMessage;
        sendAudioCapabilitiesRef.current = sendAudioCapabilities;
        sendVideoCapabilitiesRef.current = sendVideoCapabilities;
        sendVideoKeyframeRequestRef.current = sendVideoKeyframeRequest;
        feedIncomingVideoFrameRef.current = feedIncomingVideoFrame;
        resetVideoReceiverRef.current = resetVideoReceiver;
        stopLocalShareRef.current = stopScreenShare;
        reannounceShareRef.current = reannounceScreenShare;
        isLocalSharingRef.current = isSharing;
        isVideoChannelConnectedRef.current = isVideoChannelConnected;
        getVideoBufferedAmountRef.current = getVideoBufferedAmount;
    }, [
        sendMessage,
        sendAudioMessage,
        sendVideoMessage,
        getVideoBufferedAmount,
        sendAudioCapabilities,
        sendVideoCapabilities,
        sendVideoKeyframeRequest,
        feedIncomingVideoFrame,
        resetVideoReceiver,
        stopScreenShare,
        reannounceScreenShare,
        isSharing,
        isVideoChannelConnected,
    ]);

    // Clock
    useEffect(() => {
        const timer = setInterval(() => setTime(new Date()), 1000);
        return () => clearInterval(timer);
    }, []);

    // Keyboard shortcuts: `M` toggles mute; Hold `Space` while muted acts as Push-to-Talk
    const pttHeldRef = useRef(false);
    const isMutedStateRef = useRef(isMuted);
    useEffect(() => {
        isMutedStateRef.current = isMuted;
    }, [isMuted]);

    useEffect(() => {
        if (!hasEnteredRoom) return;

        const releasePtt = () => {
            if (!pttHeldRef.current) return;
            pttHeldRef.current = false;
            setIsPushToTalkActive(false);
            setMuted(true);
        };

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            if (isEditableElement(e.target)) return;

            if (e.code === 'KeyM' && !e.repeat) {
                e.preventDefault();
                if (pttHeldRef.current) {
                    pttHeldRef.current = false;
                    setIsPushToTalkActive(false);
                }
                toggleMute();
            } else if (e.code === 'Space' && !e.repeat && isMutedStateRef.current) {
                e.preventDefault();
                pttHeldRef.current = true;
                setIsPushToTalkActive(true);
                setMuted(false);
            }
        };

        const handleKeyUp = (e: KeyboardEvent) => {
            if (e.code === 'Space') {
                releasePtt();
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        window.addEventListener('blur', releasePtt);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
            window.removeEventListener('blur', releasePtt);
            releasePtt();
        };
    }, [hasEnteredRoom, setMuted, toggleMute]);

    // Merge live speaking state into participant list
    const enrichedParticipants = useMemo(
        () =>
            participants.map((p) => ({
                ...p,
                isSpeaking: speakingUserIds.has(p.id),
            })),
        [participants, speakingUserIds]
    );

    // --- UI Handlers ---

    const handleLobbyJoin = useCallback(
        ({ username: chosenName, startUnmuted }: { username: string; startUnmuted: boolean }) => {
            localStorage.setItem('username', chosenName);
            setUsername(chosenName);
            setHasEnteredRoom(true);
            if (startUnmuted) {
                setMuted(false);
            }
        },
        [setMuted]
    );

    const handleCopyInviteLink = useCallback(async () => {
        const inviteUrl = `${window.location.origin}/meeting/${encodeURIComponent(roomId)}`;
        try {
            await navigator.clipboard.writeText(inviteUrl);
            setCopiedInvite(true);
            pushToast('Invite link copied to clipboard.', 'success');
            if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
            copyTimerRef.current = setTimeout(() => setCopiedInvite(false), 2000);
        } catch {
            pushToast('Could not copy invite link.', 'error');
        }
    }, [pushToast, roomId]);

    const handleSetSidePanelMode = useCallback((mode: SidePanelMode) => {
        setSidePanelMode(mode);
        if (mode === 'chat') {
            setUnreadChatCount(0);
        }
        if (isMobileViewportRef.current) {
            setMobileDrawerOpen(true);
        }
    }, []);

    const handleToggleMobileDrawer = useCallback(() => {
        setMobileDrawerOpen((open) => {
            const nextOpen = !open;
            if (nextOpen && (!sharingUserId || sidePanelMode === 'chat')) {
                setUnreadChatCount(0);
            }
            return nextOpen;
        });
    }, [sharingUserId, sidePanelMode]);

    const handleSendMessage = (text: string) => {
        if (sendSocketMessageRef.current) {
            const msg = createChatTextMessage(currentUserId, text);
            sendSocketMessageRef.current(msg);
            const newMsg: ChatMessage = {
                senderId: currentUserId,
                senderName: 'You',
                subType: 'TEXT',
                text,
                timestamp: Date.now(),
                isSelf: true,
            };
            setChatMessages((prev) => [...prev, newMsg]);
        }
    };

    const handleSendImage = (image: Uint8Array) => {
        if (sendSocketMessageRef.current) {
            const msg = createChatImageMessage(currentUserId, image);
            sendSocketMessageRef.current(msg);
            const newMsg: ChatMessage = {
                senderId: currentUserId,
                senderName: 'You',
                subType: 'IMAGE',
                image,
                imageUrl: createTrackedImageBlobUrl(image),
                timestamp: Date.now(),
                isSelf: true,
            };
            setChatMessages((prev) => [...prev, newMsg]);
        }
    };

    // Show Pre-Join Lobby for direct-link visitors before connecting WebSockets
    if (!hasEnteredRoom) {
        return (
            <PreJoinLobby
                roomId={roomId}
                initialUsername={username}
                audioInputs={audioInputs}
                audioOutputs={audioOutputs}
                selectedInputId={selectedAudioInputId}
                selectedOutputId={selectedAudioOutputId}
                supportsOutputSelection={supportsOutputSelection}
                onSelectInput={selectInputDevice}
                onSelectOutput={selectOutputDevice}
                onRefreshDevices={refreshDevices}
                onJoin={handleLobbyJoin}
            />
        );
    }

    const panelShowsChat = !sharingUserId || sidePanelMode === 'chat';

    return (
        <main className="h-screen bg-black text-white selection:bg-blue-500/30 flex flex-col overflow-hidden relative">
            {/* Non-blocking Toasts */}
            {toasts.length > 0 && (
                <div className="fixed top-20 right-4 z-50 flex flex-col gap-2 max-w-xs w-full pointer-events-none">
                    {toasts.map((toast) => (
                        <div
                            key={toast.id}
                            className={`pointer-events-auto px-4 py-2.5 rounded-xl border backdrop-blur-xl shadow-2xl text-xs font-medium flex items-center gap-2.5 ${
                                toast.tone === 'error'
                                    ? 'bg-red-950/90 border-red-500/40 text-red-200'
                                    : toast.tone === 'success'
                                      ? 'bg-emerald-950/90 border-emerald-500/40 text-emerald-200'
                                      : 'bg-neutral-900/90 border-white/15 text-neutral-100'
                            }`}
                        >
                            <span
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                    toast.tone === 'error'
                                        ? 'bg-red-400'
                                        : toast.tone === 'success'
                                          ? 'bg-emerald-400'
                                          : 'bg-blue-400'
                                }`}
                            />
                            <span>{toast.message}</span>
                        </div>
                    ))}
                </div>
            )}

            {/* Connection Error Overlay */}
            {connectionError && (
                <div className="absolute inset-0 z-50 bg-black/80 backdrop-blur-md flex flex-col items-center justify-center p-6 text-center">
                    <div className="max-w-md w-full bg-neutral-900 border border-white/10 p-8 rounded-3xl shadow-2xl">
                        <div className="w-16 h-16 rounded-full bg-red-500/20 flex items-center justify-center mx-auto mb-6">
                            <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-red-500"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></svg>
                        </div>
                        <h2 className="text-2xl font-bold mb-2">
                            {connectionError.code === 4004 ? "Meeting Not Found" : "Connection Lost"}
                        </h2>
                        <p className="text-neutral-400 mb-8">
                            {connectionError.code === 4004
                                ? "This meeting doesn't exist or hasn't been started yet. Please check the ID or ask the host to start the meeting."
                                : "We couldn't automatically restore your connection to the meeting server."}
                        </p>

                        <div className="flex gap-4 justify-center">
                            <button
                                onClick={() => (window.location.href = '/')}
                                className="px-6 py-3 rounded-xl bg-white/10 hover:bg-white/20 transition text-sm font-semibold"
                            >
                                Go Home
                            </button>
                            {connectionError.code !== 4004 && (
                                <button
                                    onClick={reconnectNow}
                                    className="px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-500 transition text-sm font-semibold text-white shadow-lg shadow-blue-500/20"
                                >
                                    Reconnect
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* Header */}
            <header className="flex-none h-16 border-b border-white/10 flex justify-between items-center px-4 sm:px-6 bg-neutral-900/30 backdrop-blur-md z-10 gap-3">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-full bg-blue-600 flex items-center justify-center shrink-0">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"></path><path d="M2 17l10 5 10-5"></path><path d="M2 12l10 5 10-5"></path></svg>
                    </div>
                    <div className="min-w-0">
                        <h1 className="font-bold text-base sm:text-lg tracking-tight leading-tight">Pulse</h1>
                        <div className="flex items-center gap-2 text-xs text-neutral-400">
                            <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                    isConnected
                                        ? 'bg-green-500 animate-pulse'
                                        : connectionState === 'reconnecting'
                                          ? 'bg-amber-400 animate-pulse'
                                          : 'bg-red-500'
                                }`}
                            />
                            <span>{enrichedParticipants.length} Online</span>
                            <span className="hidden sm:inline">•</span>
                            <span className="hidden sm:inline font-mono opacity-60 truncate">
                                {roomId}
                            </span>
                        </div>
                    </div>
                </div>

                <div className="flex items-center gap-2 sm:gap-3 shrink-0">
                    {/* Copy Invite Link */}
                    <button
                        type="button"
                        onClick={() => void handleCopyInviteLink()}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium transition-colors ${
                            copiedInvite
                                ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-300'
                                : 'bg-white/5 border-white/10 text-neutral-200 hover:bg-white/10'
                        }`}
                        title="Copy clean meeting invite link"
                    >
                        {copiedInvite ? (
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                        ) : (
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>
                        )}
                        <span className="hidden sm:inline">{copiedInvite ? 'Copied' : 'Invite'}</span>
                    </button>

                    {/* Mobile Side Panel Toggle */}
                    <button
                        type="button"
                        onClick={handleToggleMobileDrawer}
                        className="md:hidden relative flex items-center justify-center w-9 h-9 rounded-xl bg-white/5 border border-white/10 text-neutral-200 hover:bg-white/10 transition-colors"
                        title={panelShowsChat ? 'Open Chat' : 'Open Participants'}
                        aria-label="Toggle Side Panel"
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>
                        {unreadChatCount > 0 && (
                            <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-blue-500 text-white text-[10px] font-bold flex items-center justify-center">
                                {unreadChatCount > 99 ? '99+' : unreadChatCount}
                            </span>
                        )}
                    </button>

                    <div className="hidden sm:block font-mono text-neutral-500 text-sm">
                        {time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </div>
                </div>
            </header>

            {/* Non-blocking Auto-Reconnect Banner */}
            {connectionState === 'reconnecting' && !connectionError && (
                <div className="flex-none bg-amber-500/15 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-200 flex items-center justify-center gap-3 z-20">
                    <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
                    <span>
                        Connection interrupted. Reconnecting (attempt {reconnectAttempt}/{maxReconnectAttempts})…
                    </span>
                    <button
                        type="button"
                        onClick={reconnectNow}
                        className="px-2.5 py-0.5 rounded-lg bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-100 font-semibold transition-colors"
                    >
                        Retry now
                    </button>
                </div>
            )}

            {/* Main Content Area */}
            <div className="flex-1 flex overflow-hidden relative">
                {/* Center / Main View */}
                {sharingUserId ? (
                    <div className="flex-1 bg-neutral-950 flex flex-col relative md:border-r border-white/10 p-2 sm:p-4 pb-24 sm:pb-24 min-w-0">
                        <div className="flex-1 relative rounded-2xl overflow-hidden border border-white/5 bg-black shadow-2xl">
                            <ScreenSharePlayer
                                mode={screenShareMode}
                                inputRef={screenShareInputRef}
                                pendingChunksRef={pendingMseChunksRef}
                                frameInputRef={screenShareFrameInputRef}
                                clearCanvasRef={screenShareClearCanvasRef}
                                mimeType={screenShareMimeType}
                                videoStats={videoStats}
                            />

                            <div className="absolute top-3 left-3 bg-red-500/90 text-white text-xs font-bold px-3 py-1.5 rounded-full flex items-center gap-2 backdrop-blur-md shadow-lg pointer-events-none">
                                <span className="w-2 h-2 rounded-full bg-white animate-pulse"></span>
                                {enrichedParticipants.find((p) => p.id === sharingUserId)?.name || 'Unknown'}&apos;s Screen
                            </div>
                        </div>
                    </div>
                ) : (
                    <div className="flex-1 overflow-y-auto p-4 pb-24 custom-scrollbar bg-neutral-900/50 min-w-0">
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 sm:gap-4">
                            {enrichedParticipants.map((p) => (
                                <div
                                    key={p.id}
                                    className={`
                                        relative group transition-all duration-300
                                        aspect-square rounded-3xl bg-neutral-900/60 border p-5 flex flex-col items-center justify-between hover:bg-neutral-800/80
                                        ${
                                            p.isSpeaking
                                                ? 'border-emerald-500/50 shadow-[0_0_24px_rgba(16,185,129,0.16)]'
                                                : 'border-white/10'
                                        }
                                    `}
                                >
                                    <div className="h-3" />

                                    {/* Avatar */}
                                    <div
                                        className={`
                                            rounded-full flex items-center justify-center font-bold relative transition-all w-16 h-16 text-xl
                                            ${
                                                p.id === currentUserId
                                                    ? 'bg-blue-600 text-white shadow-[0_0_20px_rgba(37,99,235,0.3)]'
                                                    : 'bg-neutral-800 text-neutral-300'
                                            }
                                            ${p.isSpeaking ? 'ring-2 ring-emerald-400 ring-offset-2 ring-offset-neutral-900' : ''}
                                        `}
                                    >
                                        {p.name.charAt(0).toUpperCase()}
                                        {p.isSpeaking && (
                                            <div className="absolute inset-0 rounded-full border-2 border-emerald-400 animate-ping opacity-45" />
                                        )}
                                    </div>

                                    {/* User Info & Speaking Visualizer */}
                                    <div className="w-full text-center space-y-1.5">
                                        <div className="flex items-center gap-1.5 justify-center">
                                            <span
                                                className={`truncate text-sm font-medium ${
                                                    p.id === currentUserId ? 'text-white' : 'text-neutral-300'
                                                }`}
                                            >
                                                {p.name} {p.id === currentUserId && '(You)'}
                                            </span>
                                        </div>

                                        <div className="flex justify-center gap-1 h-3.5 items-end">
                                            {p.isSpeaking && (
                                                <>
                                                    <span className="w-1 bg-emerald-400 rounded-full animate-[bounce_0.9s_infinite] h-full" />
                                                    <span className="w-1 bg-emerald-400 rounded-full animate-[bounce_1.1s_infinite] h-2/3" />
                                                    <span className="w-1 bg-emerald-400 rounded-full animate-[bounce_0.75s_infinite] h-3/4" />
                                                </>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* Mobile Backdrop */}
                {mobileDrawerOpen && (
                    <div
                        className="fixed inset-0 bg-black/60 backdrop-blur-xs z-30 md:hidden"
                        onClick={() => setMobileDrawerOpen(false)}
                    />
                )}

                {/* Side Panel (Desktop persistent sidebar, Mobile slide-over drawer) */}
                <aside
                    className={`
                        fixed inset-y-0 right-0 z-40 w-full max-w-sm bg-neutral-900 border-l border-white/10 flex flex-col transition-transform duration-300
                        ${mobileDrawerOpen ? 'translate-x-0' : 'translate-x-full'}
                        md:static md:translate-x-0 md:z-auto md:max-w-none
                        ${sharingUserId ? 'md:w-80' : 'md:w-96'}
                    `}
                >
                    {/* Mobile Drawer Header Bar */}
                    <div className="flex md:hidden items-center justify-between px-4 py-3 border-b border-white/10 bg-neutral-950/60">
                        <div className="flex items-center gap-2">
                            {sharingUserId ? (
                                <div className="flex bg-white/5 p-0.5 rounded-lg">
                                    <button
                                        type="button"
                                        onClick={() => handleSetSidePanelMode('users')}
                                        className={`px-3 py-1 rounded-md text-xs font-medium ${
                                            sidePanelMode === 'users'
                                                ? 'bg-neutral-700 text-white'
                                                : 'text-neutral-400'
                                        }`}
                                    >
                                        Participants ({enrichedParticipants.length})
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleSetSidePanelMode('chat')}
                                        className={`px-3 py-1 rounded-md text-xs font-medium ${
                                            sidePanelMode === 'chat'
                                                ? 'bg-neutral-700 text-white'
                                                : 'text-neutral-400'
                                        }`}
                                    >
                                        Chat
                                    </button>
                                </div>
                            ) : (
                                <span className="text-sm font-semibold text-neutral-200">Chat</span>
                            )}
                        </div>
                        <button
                            type="button"
                            onClick={() => setMobileDrawerOpen(false)}
                            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10"
                            aria-label="Close panel"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                        </button>
                    </div>

                    {panelShowsChat ? (
                        <Chat
                            className="flex-1 min-h-0"
                            hideHeaderOnMobile
                            messages={chatMessages}
                            onSendMessage={handleSendMessage}
                            onSendImage={handleSendImage}
                        />
                    ) : (
                        <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
                            <div className="hidden md:block p-4 border-b border-white/10 font-semibold text-neutral-200">
                                Participants ({enrichedParticipants.length})
                            </div>
                            <div className="flex-1 overflow-y-auto p-2 space-y-2 custom-scrollbar">
                                {enrichedParticipants.map((p) => (
                                    <div
                                        key={p.id}
                                        className={`flex items-center gap-3 p-3 rounded-xl border transition-colors ${
                                            p.isSpeaking
                                                ? 'bg-emerald-500/10 border-emerald-500/30'
                                                : 'bg-white/5 hover:bg-white/10 border-transparent hover:border-white/10'
                                        }`}
                                    >
                                        <div
                                            className={`
                                                w-8 h-8 rounded-full flex items-center justify-center font-bold text-xs shrink-0
                                                ${p.id === currentUserId ? 'bg-blue-600 text-white' : 'bg-neutral-800 text-neutral-400'}
                                                ${p.isSpeaking ? 'ring-2 ring-emerald-400' : ''}
                                            `}
                                        >
                                            {p.name.charAt(0).toUpperCase()}
                                        </div>
                                        <div className="flex-1 min-w-0">
                                            <div className="text-sm font-medium text-neutral-200 truncate">
                                                {p.name} {p.id === currentUserId && '(You)'}
                                            </div>
                                            <div
                                                className={`text-xs ${
                                                    p.isSpeaking ? 'text-emerald-400' : 'text-neutral-500'
                                                }`}
                                            >
                                                {p.isSpeaking ? 'Speaking...' : 'Listener'}
                                            </div>
                                        </div>
                                        {p.isSpeaking && (
                                            <div className="flex gap-0.5 items-end h-3 w-4 justify-center">
                                                <span className="w-0.5 h-full bg-emerald-400 animate-pulse" />
                                                <span className="w-0.5 h-2/3 bg-emerald-400 animate-pulse" />
                                                <span className="w-0.5 h-full bg-emerald-400 animate-pulse" />
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </aside>
            </div>

            {/* Dock / Controls */}
            <AudioHandler
                isMuted={isMuted}
                isPushToTalkActive={isPushToTalkActive}
                onToggleMute={toggleMute}
                isSharing={isSharing}
                hasScreenAudio={hasScreenAudio}
                shareSystemAudio={shareSystemAudio}
                onToggleShareSystemAudio={setShareSystemAudio}
                onStartScreenShare={startScreenShare}
                onStopScreenShare={() => stopScreenShare()}
                isConnected={isConnected}
                connectionState={connectionState}
                sidePanelMode={sidePanelMode}
                onSetSidePanelMode={handleSetSidePanelMode}
                showSidePanelControls={!!sharingUserId}
                unreadChatCount={unreadChatCount}
                audioInputs={audioInputs}
                audioOutputs={audioOutputs}
                selectedAudioInputId={selectedAudioInputId}
                selectedAudioOutputId={selectedAudioOutputId}
                supportsOutputSelection={supportsOutputSelection}
                onSelectAudioInput={selectInputDevice}
                onSelectAudioOutput={selectOutputDevice}
                localAudioLevel={localAudioLevel}
                audioStats={audioStats}
                videoStats={videoStats}
                videoQuality={videoQuality}
                onChangeVideoQuality={setVideoQuality}
            />
        </main>
    );
}
