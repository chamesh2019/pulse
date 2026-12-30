import { DurableObject } from "cloudflare:workers";
import {
    AudioCapabilities,
    audioConfigsEqual,
    defaultAudioConfig,
    encodeAudioConfigMessage,
    LEGACY_CAPABILITIES,
    NegotiatedAudioConfig,
    negotiateRoomAudioConfig,
    parseAudioCapabilities,
} from "./audioNegotiation";
import { STREAM_TYPE_LENGTH, STREAM_TYPES, USER_ID_LENGTH } from "./constants";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toUint8Array(data: unknown): Uint8Array | null {
    if (data instanceof Uint8Array) return data;
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (
        data instanceof ArrayBuffer ||
        Object.prototype.toString.call(data) === "[object ArrayBuffer]"
    ) {
        return new Uint8Array(data as ArrayBuffer);
    }
    return null;
}

export class MeetingRoom extends DurableObject<unknown> {

    sessions: Set<WebSocket> = new Set();
    users: Map<WebSocket, { userID: string, username: string }> = new Map();
    audioCapabilities: Map<WebSocket, AudioCapabilities> = new Map();
    currentAudioConfig: NegotiatedAudioConfig = defaultAudioConfig("initial");

    constructor(ctx: DurableObjectState, env: unknown) {
        super(ctx, env);
    }

    hostKey: string | null = null;

    async fetch(request: Request): Promise<Response> {
        if (request.method === "OPTIONS") {
            return new Response(null, {
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                    "Access-Control-Allow-Headers": "Content-Type",
                }
            });
        }

        if (request.headers.get("Upgrade") !== "websocket") {
            return new Response("Method not allowed", { status: 405 });
        }

        const url = new URL(request.url);
        const key = url.searchParams.get("key");

        // Room Existence / Creation Logic
        if (this.sessions.size === 0) {
            if (key) {
                this.hostKey = key;
                console.log("Room created by host with key");
            } else {
                console.log("Rejecting guest join for empty room");
                const { 0: client, 1: server } = new WebSocketPair();
                server.accept();
                server.close(4004, "Room not found");
                return new Response(null, { status: 101, webSocket: client });
            }
        }

        const { 0: client, 1: server } = new WebSocketPair();

        this.handleSession(server);

        return new Response(null, {
            status: 101,
            webSocket: client,
        });
    }

    screenShareInitSegment: Uint8Array | null = null;
    activeScreenShareUserId: string | null = null;
    activeScreenShareMimeType: string | null = null;

    handleSession(session: WebSocket) {
        session.binaryType = "arraybuffer";
        session.accept();
        this.sessions.add(session);

        session.addEventListener("message", (event) => {
            const data = toUint8Array(event.data);
            if (data) {
                this.handleBinaryMessage(session, data);
            } else if (event.data instanceof Blob) {
                void event.data.arrayBuffer().then((buf) => {
                    this.handleBinaryMessage(session, new Uint8Array(buf));
                });
            }
        });

        session.addEventListener("close", () => {
            const user = this.users.get(session);
            if (user && user.userID === this.activeScreenShareUserId) {
                console.log("Active sharer disconnected:", user.userID);
                this.activeScreenShareUserId = null;
                this.activeScreenShareMimeType = null;
                this.screenShareInitSegment = null;

                const userIdBytes = textEncoder.encode(user.userID);
                const stopMsg = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH);
                stopMsg.set(userIdBytes);
                stopMsg[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE_STOP;

                this.sessions.forEach((ws) => {
                    if (ws !== session) {
                        this.safeSend(ws, stopMsg);
                    }
                });
            }

            this.sessions.delete(session);
            this.users.delete(session);
            this.audioCapabilities.delete(session);

            this.renegotiateAudioConfig("peer-left");
            this.broadcastUserList();
        });
    }

    private handleBinaryMessage(session: WebSocket, data: Uint8Array): void {
        if (data.byteLength < USER_ID_LENGTH + STREAM_TYPE_LENGTH) {
            return;
        }

        const userIdBytes = data.slice(0, USER_ID_LENGTH);
        const streamType = data[USER_ID_LENGTH];
        const buffer = data.slice(USER_ID_LENGTH + STREAM_TYPE_LENGTH);

        const userId = textDecoder.decode(userIdBytes);

        if (streamType === STREAM_TYPES.AUDIO_CAPABILITIES) {
            const parsedCaps = parseAudioCapabilities(buffer);
            if (parsedCaps) {
                this.audioCapabilities.set(session, parsedCaps);
                // If the user has already joined (e.g. runtime codec fallback), renegotiate immediately
                if (this.users.has(session)) {
                    this.renegotiateAudioConfig("capabilities-updated", session);
                }
            }
            return;
        }

        if (streamType === STREAM_TYPES.JOIN_REQUEST) {
            const username = textDecoder.decode(buffer);
            this.users.set(session, { userID: userId, username });

            // Modern clients send AUDIO_CAPABILITIES before JOIN_REQUEST over the ordered WebSocket.
            // Absence of capabilities indicates a legacy PCM-only client.
            if (!this.audioCapabilities.has(session)) {
                this.audioCapabilities.set(session, LEGACY_CAPABILITIES);
            }

            console.log("User joined", userId, username);

            if (this.activeScreenShareUserId) {
                const senderIdBytes = textEncoder.encode(this.activeScreenShareUserId);

                if (this.activeScreenShareMimeType) {
                    const mimeBytes = textEncoder.encode(this.activeScreenShareMimeType);
                    const startMsg = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + mimeBytes.length);
                    startMsg.set(senderIdBytes);
                    startMsg[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE_START;
                    startMsg.set(mimeBytes, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
                    this.safeSend(session, startMsg);
                }

                if (this.screenShareInitSegment) {
                    const initMsg = new Uint8Array(
                        USER_ID_LENGTH + STREAM_TYPE_LENGTH + this.screenShareInitSegment.length
                    );
                    initMsg.set(senderIdBytes);
                    initMsg[USER_ID_LENGTH] = STREAM_TYPES.SCREEN_SHARE;
                    initMsg.set(this.screenShareInitSegment, USER_ID_LENGTH + STREAM_TYPE_LENGTH);

                    console.log("Sending cached screen share init segment to new user");
                    this.safeSend(session, initMsg);
                }
            }

            this.renegotiateAudioConfig("peer-joined", session);
            this.broadcastUserList();
            return;
        } else if (streamType === STREAM_TYPES.SCREEN_SHARE) {
            if (this.activeScreenShareUserId !== userId) {
                console.log("New screen share started by", userId);
                this.activeScreenShareUserId = userId;
                this.screenShareInitSegment = buffer;
            } else if (this.activeScreenShareUserId === userId && !this.screenShareInitSegment) {
                this.screenShareInitSegment = buffer;
            }
        } else if (streamType === STREAM_TYPES.SCREEN_SHARE_START) {
            const mimeType = textDecoder.decode(buffer);
            console.log("Screen share started by", userId, "with mime", mimeType);
            this.activeScreenShareUserId = userId;
            this.activeScreenShareMimeType = mimeType;
            this.screenShareInitSegment = null;
        } else if (streamType === STREAM_TYPES.SCREEN_SHARE_STOP) {
            if (this.activeScreenShareUserId === userId) {
                console.log("Screen share stopped by", userId);
                this.activeScreenShareUserId = null;
                this.activeScreenShareMimeType = null;
                this.screenShareInitSegment = null;
            }
        }

        this.sessions.forEach((ws) => {
            if (ws !== session) {
                this.safeSend(ws, data);
            }
        });
    }

    private safeSend(ws: WebSocket, data: ArrayBuffer | Uint8Array): void {
        if (ws.readyState === WebSocket.OPEN) {
            try {
                ws.send(data);
            } catch (err) {
                console.error("Failed to send WebSocket message:", err);
            }
        }
    }

    private renegotiateAudioConfig(reason: string, notifySession?: WebSocket): void {
        const activeCaps: AudioCapabilities[] = [];
        for (const ws of this.users.keys()) {
            const caps = this.audioCapabilities.get(ws);
            if (caps) {
                activeCaps.push(caps);
            }
        }

        const nextConfig = negotiateRoomAudioConfig(activeCaps, reason);
        const changed = !audioConfigsEqual(this.currentAudioConfig, nextConfig);
        this.currentAudioConfig = nextConfig;

        const configMsg = encodeAudioConfigMessage(nextConfig);

        if (changed) {
            this.sessions.forEach((ws) => {
                const caps = this.audioCapabilities.get(ws);
                if (!caps?.legacy) {
                    this.safeSend(ws, configMsg);
                }
            });
        } else if (notifySession) {
            const caps = this.audioCapabilities.get(notifySession);
            if (!caps?.legacy) {
                this.safeSend(notifySession, configMsg);
            }
        }
    }

    broadcastUserList() {
        const users = Array.from(this.users.values());

        console.log("Broadcasting user list to", this.users.size, "users");

        let totalSize = USER_ID_LENGTH + STREAM_TYPE_LENGTH + 1;
        const userBuffers: { id: Uint8Array, nameBytes: Uint8Array }[] = [];

        for (const u of users) {
            userBuffers.push({
                id: textEncoder.encode(u.userID),
                nameBytes: textEncoder.encode(u.username)
            });
        }

        for (const u of userBuffers) {
            totalSize += USER_ID_LENGTH + 1 + u.nameBytes.length;
        }

        const response = new Uint8Array(totalSize);
        let offset = 0;

        const systemId = new Uint8Array(USER_ID_LENGTH);

        response.set(systemId, offset);
        offset += USER_ID_LENGTH;

        response[offset] = STREAM_TYPES.USER_LIST_UPDATE;
        offset += STREAM_TYPE_LENGTH;

        response[offset] = users.length;
        offset += 1;

        for (const u of userBuffers) {
            response.set(u.id, offset);
            offset += USER_ID_LENGTH;

            response[offset] = u.nameBytes.length;
            offset += 1;

            response.set(u.nameBytes, offset);
            offset += u.nameBytes.length;
        }

        this.sessions.forEach((ws) => {
            this.safeSend(ws, response);
        });
    }
}
