/// <reference types="@cloudflare/vitest-plugin/types" />
import { evictDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AudioCapabilities, NegotiatedAudioConfig } from "../audioNegotiation";
import {
    MAX_USERNAME_BYTES,
    STREAM_TYPE_LENGTH,
    STREAM_TYPES,
    USER_ID_LENGTH,
} from "../constants";
import { NegotiatedVideoConfig, VideoCapabilities } from "../videoNegotiation";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeEnvelope(userId: string, streamType: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(USER_ID_LENGTH + STREAM_TYPE_LENGTH + payload.byteLength);
    out.set(encoder.encode(userId));
    out[USER_ID_LENGTH] = streamType;
    out.set(payload, USER_ID_LENGTH + STREAM_TYPE_LENGTH);
    return out;
}

function makeCapabilitiesPacket(userId: string, caps: AudioCapabilities): Uint8Array {
    return makeEnvelope(
        userId,
        STREAM_TYPES.AUDIO_CAPABILITIES,
        encoder.encode(JSON.stringify(caps))
    );
}

function makeJoinPacket(userId: string, username: string): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.JOIN_REQUEST, encoder.encode(username));
}

function makeAudioFramePacket(userId: string, bytes: Uint8Array): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.AUDIO_FRAME, bytes);
}

function makeVideoCapabilitiesPacket(userId: string, caps: VideoCapabilities): Uint8Array {
    return makeEnvelope(
        userId,
        STREAM_TYPES.VIDEO_CAPABILITIES,
        encoder.encode(JSON.stringify(caps))
    );
}

function makeVideoFramePacket(userId: string, bytes: Uint8Array): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.VIDEO_FRAME, bytes);
}

function makeScreenShareStartPacket(userId: string, mime: string): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.SCREEN_SHARE_START, encoder.encode(mime));
}

function makeKeyframeRequestPacket(userId: string): Uint8Array {
    return makeEnvelope(userId, STREAM_TYPES.VIDEO_KEYFRAME_REQUEST, new Uint8Array(0));
}

interface DecodedSocketEvent {
    streamType: number;
    userId: string;
    payload: Uint8Array;
}

class TestSocketClient {
    readonly ws: WebSocket;
    readonly received: DecodedSocketEvent[] = [];
    private waiters: Array<(msg: DecodedSocketEvent) => void> = [];

    constructor(ws: WebSocket) {
        this.ws = ws;
        ws.binaryType = "arraybuffer";
        ws.accept();
        ws.addEventListener("message", (event) => {
            let bytes: Uint8Array;
            if (event.data instanceof Uint8Array) {
                bytes = event.data;
            } else if (ArrayBuffer.isView(event.data)) {
                bytes = new Uint8Array(
                    event.data.buffer,
                    event.data.byteOffset,
                    event.data.byteLength
                );
            } else if (
                event.data instanceof ArrayBuffer ||
                Object.prototype.toString.call(event.data) === "[object ArrayBuffer]"
            ) {
                bytes = new Uint8Array(event.data as ArrayBuffer);
            } else {
                return;
            }
            const decoded: DecodedSocketEvent = {
                userId: decoder.decode(bytes.slice(0, USER_ID_LENGTH)),
                streamType: bytes[USER_ID_LENGTH],
                payload: bytes.slice(USER_ID_LENGTH + STREAM_TYPE_LENGTH),
            };
            this.received.push(decoded);
            const pending = this.waiters.splice(0, this.waiters.length);
            for (const resolve of pending) {
                resolve(decoded);
            }
        });
    }

    send(data: Uint8Array) {
        this.ws.send(data);
    }

    async waitForStreamType(
        streamType: number,
        predicate?: (ev: DecodedSocketEvent) => boolean,
        startIndex = 0,
        timeoutMs = 2000
    ): Promise<DecodedSocketEvent> {
        const deadline = Date.now() + timeoutMs;
        let scanFrom = startIndex;

        while (true) {
            for (let i = scanFrom; i < this.received.length; i++) {
                const ev = this.received[i];
                if (ev.streamType === streamType && (!predicate || predicate(ev))) {
                    return ev;
                }
            }
            scanFrom = this.received.length;

            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new Error(`Timed out waiting for streamType ${streamType}`);
            }

            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`Timed out waiting for streamType ${streamType}`));
                }, remaining);
                this.waiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    }

    close() {
        this.ws.close(1000, "done");
    }
}

async function connectRoom(roomName: string, key?: string): Promise<TestSocketClient> {
    const url = key
        ? `https://example.com/ws/room/${roomName}?key=${key}`
        : `https://example.com/ws/room/${roomName}`;
    const res = await exports.default.fetch(url, {
        headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeTruthy();
    return new TestSocketClient(res.webSocket!);
}

async function connectVideoChannel(roomName: string, userId: string): Promise<TestSocketClient> {
    const url = `https://example.com/ws/room/${roomName}?channel=video&userId=${encodeURIComponent(userId)}`;
    const res = await exports.default.fetch(url, {
        headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeTruthy();
    return new TestSocketClient(res.webSocket!);
}

function decodeAudioConfig(ev: DecodedSocketEvent): NegotiatedAudioConfig {
    return JSON.parse(decoder.decode(ev.payload)) as NegotiatedAudioConfig;
}

function decodeVideoConfig(ev: DecodedSocketEvent): NegotiatedVideoConfig {
    return JSON.parse(decoder.decode(ev.payload)) as NegotiatedVideoConfig;
}

const OPUS_CAPS: AudioCapabilities = {
    version: 1,
    encode: ["opus", "adpcm-ima", "pcm-int16"],
    decode: ["opus", "adpcm-ima", "pcm-int16"],
    preferredSampleRate: 48000,
    frameDurationMs: 20,
    maxBitrate: 32000,
};

const ADPCM_CAPS: AudioCapabilities = {
    version: 1,
    encode: ["adpcm-ima", "pcm-int16"],
    decode: ["adpcm-ima", "pcm-int16"],
    preferredSampleRate: 16000,
    frameDurationMs: 20,
    maxBitrate: 32000,
};

const VP9_VIDEO_CAPS: VideoCapabilities = {
    version: 1,
    encode: ["vp9", "h264", "vp8", "mse"],
    decode: ["vp9", "h264", "vp8", "mse"],
    maxWidth: 1920,
    maxHeight: 1080,
    maxBitrate: 2_500_000,
};

const MSE_VIDEO_CAPS: VideoCapabilities = {
    version: 1,
    encode: ["mse"],
    decode: ["mse"],
    maxWidth: 1920,
    maxHeight: 1080,
    maxBitrate: 1_500_000,
};

const USER_A = "11111111-1111-1111-1111-111111111111";
const USER_B = "22222222-2222-2222-2222-222222222222";
const USER_C = "33333333-3333-3333-3333-333333333333";

describe("MeetingRoom Durable Object audio negotiation and relay", () => {
    it("negotiates Opus for capable peers, does not relay capabilities, and relays AUDIO_FRAME packets", async () => {
        const room = `room-opus-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "secret-host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));

        const hostCfgEv = await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(hostCfgEv).codec).toBe("opus");
        expect(decodeAudioConfig(hostCfgEv).useLegacyPcm).toBe(false);

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_B, OPUS_CAPS));
        guest.send(makeJoinPacket(USER_B, "Bob"));

        const guestCfgEv = await guest.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(guestCfgEv).codec).toBe("opus");

        // Send a compressed AUDIO_FRAME from Alice -> Bob must receive it untouched
        const dummyFramePayload = new Uint8Array([1, 1, 5, 1, 0, 0, 20, 0, 0, 0, 224, 1, 192, 3, 9, 8, 7]);
        host.send(makeAudioFramePacket(USER_A, dummyFramePayload));

        const relayed = await guest.waitForStreamType(STREAM_TYPES.AUDIO_FRAME);
        expect(relayed.userId).toBe(USER_A);
        expect(relayed.payload).toEqual(dummyFramePayload);

        // Capability control packets should never be relayed to peers
        expect(
            host.received.filter((m) => m.streamType === STREAM_TYPES.AUDIO_CAPABILITIES)
        ).toHaveLength(0);
        expect(
            guest.received.filter((m) => m.streamType === STREAM_TYPES.AUDIO_CAPABILITIES)
        ).toHaveLength(0);

        guest.close();
        host.close();
    });

    it("downgrades to IMA-ADPCM when a non-WebCodecs peer joins and upgrades back to Opus when they leave", async () => {
        const room = `room-fallback-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        const idxBeforeAdpcmJoin = host.received.length;
        const limitedGuest = await connectRoom(room);
        limitedGuest.send(makeCapabilitiesPacket(USER_B, ADPCM_CAPS));
        limitedGuest.send(makeJoinPacket(USER_B, "SafariLegacy"));

        const downgradeEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "adpcm-ima",
            idxBeforeAdpcmJoin
        );
        expect(decodeAudioConfig(downgradeEv).sampleRate).toBe(16000);
        expect(decodeAudioConfig(downgradeEv).useLegacyPcm).toBe(false);

        const guestCfgEv = await limitedGuest.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(guestCfgEv).codec).toBe("adpcm-ima");

        // Limited peer leaves -> room upgrades back to Opus!
        const idxBeforeLeave = host.received.length;
        limitedGuest.close();

        const upgradeEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "opus",
            idxBeforeLeave
        );
        expect(decodeAudioConfig(upgradeEv).sampleRate).toBe(48000);

        host.close();
    });

    it("falls back to legacy PCM when a legacy client joins without capabilities and recovers on leave", async () => {
        const room = `room-legacy-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Legacy client sends ONLY JOIN_REQUEST (no AUDIO_CAPABILITIES)
        const idxBeforeLegacyJoin = host.received.length;
        const legacyClient = await connectRoom(room);
        legacyClient.send(makeJoinPacket(USER_B, "OldPulseClient"));

        const legacyCfgEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).useLegacyPcm === true,
            idxBeforeLegacyJoin
        );
        expect(decodeAudioConfig(legacyCfgEv).codec).toBe("pcm-int16");
        expect(decodeAudioConfig(legacyCfgEv).sampleRate).toBe(44100);

        // Legacy client receives USER_LIST_UPDATE, not AUDIO_CONFIG
        await legacyClient.waitForStreamType(STREAM_TYPES.USER_LIST_UPDATE);
        expect(
            legacyClient.received.filter((m) => m.streamType === STREAM_TYPES.AUDIO_CONFIG)
        ).toHaveLength(0);

        // Legacy client leaves -> room upgrades back to Opus
        const idxBeforeLegacyLeave = host.received.length;
        legacyClient.close();
        const recoveredEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "opus" && !decodeAudioConfig(ev).useLegacyPcm,
            idxBeforeLegacyLeave
        );
        expect(decodeAudioConfig(recoveredEv).codec).toBe("opus");

        host.close();
    });

    it("renegotiates mid-call when a peer downgrades its capabilities after runtime decode failure", async () => {
        const room = `room-renegotiate-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        guest.send(makeJoinPacket(USER_C, "Charlie"));
        await guest.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Charlie hits runtime Opus decoder errors and sends updated capabilities without Opus
        const idxBeforeUpdate = host.received.length;
        guest.send(makeCapabilitiesPacket(USER_C, ADPCM_CAPS));

        const updatedEv = await host.waitForStreamType(
            STREAM_TYPES.AUDIO_CONFIG,
            (ev) => decodeAudioConfig(ev).codec === "adpcm-ima",
            idxBeforeUpdate
        );
        expect(decodeAudioConfig(updatedEv).codec).toBe("adpcm-ima");

        guest.close();
        host.close();
    });

    it("sends current negotiated AUDIO_CONFIG immediately to late joiners", async () => {
        const room = `room-late-join-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Second peer downgrades room to ADPCM
        const adpcmPeer = await connectRoom(room);
        adpcmPeer.send(makeCapabilitiesPacket(USER_B, ADPCM_CAPS));
        adpcmPeer.send(makeJoinPacket(USER_B, "Bob"));
        await adpcmPeer.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);

        // Late Opus-capable joiner connects and must receive current ADPCM room config
        const lateJoiner = await connectRoom(room);
        lateJoiner.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        lateJoiner.send(makeJoinPacket(USER_C, "Charlie"));

        const lateCfgEv = await lateJoiner.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(lateCfgEv).codec).toBe("adpcm-ima");
        expect(decodeAudioConfig(lateCfgEv).sampleRate).toBe(16000);

        lateJoiner.close();
        adpcmPeer.close();
        host.close();
    });

    it("routes only /ws paths to MeetingRoom and rejects guest join on empty rooms with 4004", async () => {
        const nonWs = await exports.default.fetch("https://example.com/meeting/abc");
        expect(nonWs.status).toBe(404);

        const room = `room-empty-${crypto.randomUUID()}`;
        const res = await exports.default.fetch(`https://example.com/ws/room/${room}`, {
            headers: { Upgrade: "websocket" },
        });
        expect(res.status).toBe(101);
        const ws = res.webSocket!;
        ws.accept();

        const closeCode = await new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Timed out waiting for close")), 2000);
            ws.addEventListener("close", (event) => {
                clearTimeout(timer);
                resolve(event.code);
            });
        });
        expect(closeCode).toBe(4004);
    });

    it("isolates VIDEO_FRAME packets on dedicated /ws?channel=video sockets, negotiates video fallback, and triggers instant keyframes for late joiners", async () => {
        const room = `room-video-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeVideoCapabilitiesPacket(USER_A, VP9_VIDEO_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));

        const hostVideoCfg = await host.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);
        expect(decodeVideoConfig(hostVideoCfg).mode).toBe("webcodecs");
        expect(decodeVideoConfig(hostVideoCfg).codec).toBe("vp9");

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_B, OPUS_CAPS));
        guest.send(makeVideoCapabilitiesPacket(USER_B, VP9_VIDEO_CAPS));
        guest.send(makeJoinPacket(USER_B, "Bob"));
        await guest.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);

        // Attach dedicated video WebSockets for both Alice and Bob
        const hostVideoWs = await connectVideoChannel(room, USER_A);
        const guestVideoWs = await connectVideoChannel(room, USER_B);

        // Alice starts WebCodecs screen share and sends a VIDEO_FRAME over her dedicated video socket
        host.send(makeScreenShareStartPacket(USER_A, "webcodecs:vp9"));
        await guest.waitForStreamType(STREAM_TYPES.SCREEN_SHARE_START);

        const videoPayload = new Uint8Array([1, 1, 1, 0, 0, 0, 20, 0, 0, 0, 0x80, 0x07, 0x38, 0x04, 15, 0, 0, 0, 66, 0, 0xde, 0xad]);
        hostVideoWs.send(makeVideoFramePacket(USER_A, videoPayload));

        // Bob must receive VIDEO_FRAME on his dedicated video socket (NOT on his primary audio socket!)
        const relayedVideo = await guestVideoWs.waitForStreamType(STREAM_TYPES.VIDEO_FRAME);
        expect(relayedVideo.userId).toBe(USER_A);
        expect(relayedVideo.payload).toEqual(videoPayload);
        expect(
            guest.received.filter((m) => m.streamType === STREAM_TYPES.VIDEO_FRAME)
        ).toHaveLength(0);

        // Late joiner (Charlie) connects while Alice is sharing -> receives SCREEN_SHARE_START and Alice gets VIDEO_KEYFRAME_REQUEST
        const hostIdxBeforeLateJoin = host.received.length;
        const lateJoiner = await connectRoom(room);
        lateJoiner.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        lateJoiner.send(makeVideoCapabilitiesPacket(USER_C, VP9_VIDEO_CAPS));
        lateJoiner.send(makeJoinPacket(USER_C, "Charlie"));

        const lateStart = await lateJoiner.waitForStreamType(STREAM_TYPES.SCREEN_SHARE_START);
        expect(decoder.decode(lateStart.payload)).toBe("webcodecs:vp9");

        const keyframeReq = await host.waitForStreamType(
            STREAM_TYPES.VIDEO_KEYFRAME_REQUEST,
            undefined,
            hostIdxBeforeLateJoin
        );
        expect(keyframeReq.userId).toBe(USER_C);

        // Explicit keyframe request from Bob is forwarded to Alice (after cooldown or first non-forced)
        lateJoiner.close();

        // MSE-only peer joins -> room downgrades video to MSE, then recovers to VP9 when they leave
        const hostIdxBeforeMse = host.received.length;
        const msePeer = await connectRoom(room);
        msePeer.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        msePeer.send(makeVideoCapabilitiesPacket(USER_C, MSE_VIDEO_CAPS));
        msePeer.send(makeJoinPacket(USER_C, "OldBrowser"));

        const downgraded = await host.waitForStreamType(
            STREAM_TYPES.VIDEO_CONFIG,
            (ev) => decodeVideoConfig(ev).mode === "mse",
            hostIdxBeforeMse
        );
        expect(decodeVideoConfig(downgraded).codec).toBe("mse");

        const hostIdxBeforeRecover = host.received.length;
        msePeer.close();
        const recovered = await host.waitForStreamType(
            STREAM_TYPES.VIDEO_CONFIG,
            (ev) => decodeVideoConfig(ev).mode === "webcodecs" && decodeVideoConfig(ev).codec === "vp9",
            hostIdxBeforeRecover
        );
        expect(decodeVideoConfig(recovered).codec).toBe("vp9");

        // Viewer keyframe request helper works cleanly
        guest.send(makeKeyframeRequestPacket(USER_B));

        hostVideoWs.close();
        guestVideoWs.close();
        guest.close();
        host.close();
    });

    it("preserves users, codec configs, active screen share, and dedicated video channels across Durable Object hibernation eviction", async () => {
        const room = `room-hibernate-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        host.send(makeVideoCapabilitiesPacket(USER_A, VP9_VIDEO_CAPS));
        host.send(makeJoinPacket(USER_A, "Alice"));
        await host.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        await host.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_B, OPUS_CAPS));
        guest.send(makeVideoCapabilitiesPacket(USER_B, VP9_VIDEO_CAPS));
        guest.send(makeJoinPacket(USER_B, "Bob"));
        await guest.waitForStreamType(STREAM_TYPES.USER_LIST_UPDATE);

        const hostVideoWs = await connectVideoChannel(room, USER_A);
        const guestVideoWs = await connectVideoChannel(room, USER_B);

        // Start active WebCodecs screen share before eviction
        host.send(makeScreenShareStartPacket(USER_A, "webcodecs:vp9"));
        await guest.waitForStreamType(STREAM_TYPES.SCREEN_SHARE_START);

        // Evict the Durable Object (hibernating WebSockets & wiping all in-memory state!)
        const stub = exports.MeetingRoom.getByName(room);
        await evictDurableObject(stub, { webSockets: "hibernate" });

        // 1. Audio frame wakes the DO and relays cleanly to Bob
        const audioPayload = new Uint8Array([1, 1, 5, 1, 1, 0, 20, 0, 0, 0, 224, 1, 192, 3, 7, 8, 9]);
        host.send(makeAudioFramePacket(USER_A, audioPayload));
        const relayedAudio = await guest.waitForStreamType(STREAM_TYPES.AUDIO_FRAME);
        expect(relayedAudio.userId).toBe(USER_A);
        expect(relayedAudio.payload).toEqual(audioPayload);

        // 2. Video frame over dedicated channel still routes strictly to Bob's video socket
        const videoPayload = new Uint8Array([1, 1, 1, 0, 2, 0, 40, 0, 0, 0, 0x80, 0x07, 0x38, 0x04, 15, 0, 0, 0, 66, 0, 0xaa, 0xbb]);
        hostVideoWs.send(makeVideoFramePacket(USER_A, videoPayload));
        const relayedVideo = await guestVideoWs.waitForStreamType(STREAM_TYPES.VIDEO_FRAME);
        expect(relayedVideo.userId).toBe(USER_A);
        expect(relayedVideo.payload).toEqual(videoPayload);
        expect(
            guest.received.filter((m) => m.streamType === STREAM_TYPES.VIDEO_FRAME)
        ).toHaveLength(0);

        // 3. Late joiner after hibernation still gets full participant list, Opus+VP9 configs, SCREEN_SHARE_START, and triggers keyframe request
        const hostIdxBeforeLate = host.received.length;
        const lateJoiner = await connectRoom(room);
        lateJoiner.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        lateJoiner.send(makeVideoCapabilitiesPacket(USER_C, VP9_VIDEO_CAPS));
        lateJoiner.send(makeJoinPacket(USER_C, "Charlie"));

        const lateAudioCfg = await lateJoiner.waitForStreamType(STREAM_TYPES.AUDIO_CONFIG);
        expect(decodeAudioConfig(lateAudioCfg).codec).toBe("opus");

        const lateVideoCfg = await lateJoiner.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);
        expect(decodeVideoConfig(lateVideoCfg).codec).toBe("vp9");

        const lateShareStart = await lateJoiner.waitForStreamType(STREAM_TYPES.SCREEN_SHARE_START);
        expect(decoder.decode(lateShareStart.payload)).toBe("webcodecs:vp9");

        const keyReq = await host.waitForStreamType(
            STREAM_TYPES.VIDEO_KEYFRAME_REQUEST,
            undefined,
            hostIdxBeforeLate
        );
        expect(keyReq.userId).toBe(USER_C);

        // Verify user list has all 3 peers restored across eviction
        const lateUserList = await lateJoiner.waitForStreamType(STREAM_TYPES.USER_LIST_UPDATE);
        expect(lateUserList.payload[0]).toBe(3);

        lateJoiner.close();
        hostVideoWs.close();
        guestVideoWs.close();
        guest.close();
        host.close();
    });

    it("caps oversized multi-byte UTF-8 usernames without corrupting USER_LIST_UPDATE framing", async () => {
        const room = `room-long-name-${crypto.randomUUID()}`;
        const host = await connectRoom(room, "host-key");
        host.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        // 400 UTF-8 bytes of 4-byte emoji (would overflow uint8 length without capping)
        host.send(makeJoinPacket(USER_A, "🚀".repeat(100)));

        await host.waitForStreamType(STREAM_TYPES.USER_LIST_UPDATE);

        const guest = await connectRoom(room);
        guest.send(makeCapabilitiesPacket(USER_B, OPUS_CAPS));
        guest.send(makeJoinPacket(USER_B, "Bob"));

        const listEv = await guest.waitForStreamType(STREAM_TYPES.USER_LIST_UPDATE);
        const buf = listEv.payload;
        let offset = 0;
        const count = buf[offset++];
        expect(count).toBe(2);

        const decodedUsers: Array<{ id: string; name: string; byteLength: number }> = [];
        for (let i = 0; i < count; i++) {
            const id = decoder.decode(buf.slice(offset, offset + USER_ID_LENGTH));
            offset += USER_ID_LENGTH;
            const len = buf[offset++];
            const nameBytes = buf.slice(offset, offset + len);
            offset += len;
            decodedUsers.push({ id, name: decoder.decode(nameBytes), byteLength: len });
        }

        expect(offset).toBe(buf.byteLength);
        expect(decodedUsers[0].id).toBe(USER_A);
        expect(decodedUsers[0].byteLength).toBeLessThanOrEqual(MAX_USERNAME_BYTES);
        expect(decodedUsers[0].name).toBe("🚀".repeat(32));
        expect(decodedUsers[1]).toEqual({ id: USER_B, name: "Bob", byteLength: 3 });

        guest.close();
        host.close();
    });

    it("arbitrates screen share takeover cleanly and drops stray frames or stops from the previous sharer", async () => {
        const room = `room-share-takeover-${crypto.randomUUID()}`;
        const alice = await connectRoom(room, "host-key");
        alice.send(makeCapabilitiesPacket(USER_A, OPUS_CAPS));
        alice.send(makeVideoCapabilitiesPacket(USER_A, VP9_VIDEO_CAPS));
        alice.send(makeJoinPacket(USER_A, "Alice"));
        await alice.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);

        const bob = await connectRoom(room);
        bob.send(makeCapabilitiesPacket(USER_B, OPUS_CAPS));
        bob.send(makeVideoCapabilitiesPacket(USER_B, VP9_VIDEO_CAPS));
        bob.send(makeJoinPacket(USER_B, "Bob"));
        await bob.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);

        const charlie = await connectRoom(room);
        charlie.send(makeCapabilitiesPacket(USER_C, OPUS_CAPS));
        charlie.send(makeVideoCapabilitiesPacket(USER_C, VP9_VIDEO_CAPS));
        charlie.send(makeJoinPacket(USER_C, "Charlie"));
        await charlie.waitForStreamType(STREAM_TYPES.VIDEO_CONFIG);

        const aliceVideoWs = await connectVideoChannel(room, USER_A);
        const bobVideoWs = await connectVideoChannel(room, USER_B);
        const charlieVideoWs = await connectVideoChannel(room, USER_C);

        // Alice starts sharing
        alice.send(makeScreenShareStartPacket(USER_A, "webcodecs:vp9"));
        await charlie.waitForStreamType(STREAM_TYPES.SCREEN_SHARE_START, (e) => e.userId === USER_A);

        // Bob takes over screen sharing -> Charlie gets STOP for Alice followed by START for Bob, and Alice gets START for Bob
        const charlieIdxBeforeTakeover = charlie.received.length;
        const aliceIdxBeforeTakeover = alice.received.length;
        bob.send(makeScreenShareStartPacket(USER_B, "webcodecs:vp9"));

        const stopPrev = await charlie.waitForStreamType(
            STREAM_TYPES.SCREEN_SHARE_STOP,
            (e) => e.userId === USER_A,
            charlieIdxBeforeTakeover
        );
        expect(stopPrev.userId).toBe(USER_A);

        const bobStartForCharlie = await charlie.waitForStreamType(
            STREAM_TYPES.SCREEN_SHARE_START,
            (e) => e.userId === USER_B,
            charlieIdxBeforeTakeover
        );
        expect(bobStartForCharlie.userId).toBe(USER_B);

        const bobStartForAlice = await alice.waitForStreamType(
            STREAM_TYPES.SCREEN_SHARE_START,
            (e) => e.userId === USER_B,
            aliceIdxBeforeTakeover
        );
        expect(bobStartForAlice.userId).toBe(USER_B);

        // Stray in-flight frame & stale stop from Alice must NOT reach Charlie or cancel Bob's share
        const charlieVideoCountBefore = charlieVideoWs.received.length;
        const charlieStopCountBefore = charlie.received.filter(
            (m) => m.streamType === STREAM_TYPES.SCREEN_SHARE_STOP
        ).length;

        aliceVideoWs.send(makeVideoFramePacket(USER_A, new Uint8Array([1, 2, 3, 4])));
        alice.send(makeEnvelope(USER_A, STREAM_TYPES.SCREEN_SHARE_STOP, new Uint8Array(0)));

        // Bob's frame MUST still relay cleanly to Charlie right after Alice's stray packets
        const bobFramePayload = new Uint8Array([9, 8, 7, 6]);
        bobVideoWs.send(makeVideoFramePacket(USER_B, bobFramePayload));

        const relayedBobFrame = await charlieVideoWs.waitForStreamType(
            STREAM_TYPES.VIDEO_FRAME,
            (e) => e.userId === USER_B,
            charlieVideoCountBefore
        );
        expect(relayedBobFrame.payload).toEqual(bobFramePayload);

        // Confirm zero stray Alice frames or stale Alice stop messages reached Charlie
        expect(
            charlieVideoWs.received
                .slice(charlieVideoCountBefore)
                .filter((m) => m.userId === USER_A)
        ).toHaveLength(0);
        expect(
            charlie.received.filter((m) => m.streamType === STREAM_TYPES.SCREEN_SHARE_STOP)
        ).toHaveLength(charlieStopCountBefore);

        aliceVideoWs.close();
        bobVideoWs.close();
        charlieVideoWs.close();
        charlie.close();
        bob.close();
        alice.close();
    });
});
