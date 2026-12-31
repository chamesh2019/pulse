import { describe, expect, it } from "vitest";
import { STREAM_TYPES, USER_ID_LENGTH } from "../constants";
import {
    encodeVideoConfigMessage,
    LEGACY_VIDEO_CAPABILITIES,
    negotiateRoomVideoConfig,
    parseVideoCapabilities,
    VideoCapabilities,
    videoConfigsEqual,
} from "../videoNegotiation";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fullVideoCaps: VideoCapabilities = {
    version: 1,
    encode: ["vp9", "h264", "vp8", "mse"],
    decode: ["vp9", "h264", "vp8", "mse"],
    maxWidth: 1920,
    maxHeight: 1080,
    maxBitrate: 2_500_000,
};

const h264OnlyCaps: VideoCapabilities = {
    version: 1,
    encode: ["h264", "mse"],
    decode: ["h264", "mse"],
    maxWidth: 1280,
    maxHeight: 720,
    maxBitrate: 1_500_000,
};

const mseOnlyCaps: VideoCapabilities = {
    version: 1,
    encode: ["mse"],
    decode: ["mse"],
    maxWidth: 1920,
    maxHeight: 1080,
    maxBitrate: 1_500_000,
};

describe("worker video codec negotiation", () => {
    it("selects VP9 WebCodecs when all peers support it", () => {
        const cfg = negotiateRoomVideoConfig([fullVideoCaps, fullVideoCaps]);
        expect(cfg.mode).toBe("webcodecs");
        expect(cfg.codec).toBe("vp9");
        expect(cfg.maxWidth).toBe(1920);
        expect(cfg.maxHeight).toBe(1080);
    });

    it("negotiates H.264 and clamps max resolution/bitrate when a constrained WebCodecs peer joins", () => {
        const cfg = negotiateRoomVideoConfig([fullVideoCaps, h264OnlyCaps]);
        expect(cfg.mode).toBe("webcodecs");
        expect(cfg.codec).toBe("h264");
        expect(cfg.maxWidth).toBe(1280);
        expect(cfg.maxHeight).toBe(720);
        expect(cfg.maxBitrate).toBe(1_500_000);
        expect(cfg.commonDecodeCodecs).toEqual(["h264", "mse"]);
    });

    it("falls back to MSE when an MSE-only or legacy peer is present", () => {
        const mseCfg = negotiateRoomVideoConfig([fullVideoCaps, mseOnlyCaps]);
        expect(mseCfg.mode).toBe("mse");
        expect(mseCfg.codec).toBe("mse");

        const legacyCfg = negotiateRoomVideoConfig([fullVideoCaps, LEGACY_VIDEO_CAPABILITIES]);
        expect(legacyCfg.mode).toBe("mse");
        expect(legacyCfg.codec).toBe("mse");
        expect(legacyCfg.reason).toBe("legacy-client-fallback");
    });

    it("sanitizes capabilities JSON and rejects invalid payloads", () => {
        const parsed = parseVideoCapabilities(
            encoder.encode(
                JSON.stringify({
                    version: 1,
                    encode: ["bogus", "h264", "vp9"],
                    decode: ["mse", "vp9"],
                    maxWidth: 1920,
                    maxHeight: 1080,
                    maxBitrate: 2_000_000,
                })
            )
        );
        expect(parsed).toEqual({
            version: 1,
            encode: ["vp9", "h264"],
            decode: ["vp9", "mse"],
            maxWidth: 1920,
            maxHeight: 1080,
            maxBitrate: 2_000_000,
            legacy: false,
        });

        expect(parseVideoCapabilities(new Uint8Array(0))).toBeNull();
        expect(parseVideoCapabilities(encoder.encode("invalid-json"))).toBeNull();
        expect(parseVideoCapabilities(encoder.encode(JSON.stringify({ decode: [] })))).toBeNull();
    });

    it("encodes VIDEO_CONFIG with system envelope and compares equality", () => {
        const a = negotiateRoomVideoConfig([fullVideoCaps], "peer-joined");
        const b = negotiateRoomVideoConfig([fullVideoCaps], "peer-left");
        const c = negotiateRoomVideoConfig([h264OnlyCaps], "peer-joined");
        expect(videoConfigsEqual(a, b)).toBe(true);
        expect(videoConfigsEqual(a, c)).toBe(false);

        const wire = encodeVideoConfigMessage(a);
        expect(wire[USER_ID_LENGTH]).toBe(STREAM_TYPES.VIDEO_CONFIG);
        expect(JSON.parse(decoder.decode(wire.slice(USER_ID_LENGTH + 1))).codec).toBe("vp9");
    });
});
