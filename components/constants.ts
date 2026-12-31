export const STREAM_TYPES = {
    AUDIO: 1,
    VIDEO: 2,
    USER_LIST_UPDATE: 3,
    JOIN_REQUEST: 4,
    SCREEN_SHARE: 5,
    SCREEN_SHARE_STOP: 6,
    SCREEN_SHARE_START: 7,
    CHAT: 8,
    AUDIO_FRAME: 9,
    AUDIO_CAPABILITIES: 10,
    AUDIO_CONFIG: 11,
    VIDEO_FRAME: 12,
    VIDEO_CAPABILITIES: 13,
    VIDEO_CONFIG: 14,
    VIDEO_KEYFRAME_REQUEST: 15,
} as const;

export const CHAT_SUBTYPES = {
    TEXT: 0,
    IMAGE: 1
} as const;

export const AUDIO_CODEC_IDS = {
    PCM_INT16: 0,
    OPUS: 1,
    ADPCM_IMA: 2,
} as const;

export const AUDIO_FRAME_FLAGS = {
    NONE: 0,
    KEYFRAME: 0x01,
    DTX: 0x02,
    FEC: 0x04,
} as const;

export const VIDEO_CODEC_IDS = {
    VP9: 1,
    H264: 2,
    VP8: 3,
    AV1: 4,
} as const;

export const VIDEO_FRAME_FLAGS = {
    NONE: 0,
    KEYFRAME: 0x01,
    HAS_DESCRIPTION: 0x02,
    CONFIG_CHANGE: 0x04,
} as const;

export const AUDIO_PROTOCOL_VERSION = 1;
export const AUDIO_FRAME_HEADER_LENGTH = 14;
export const MAX_AUDIO_BUFFERED_BYTES = 16 * 1024;

export const VIDEO_PROTOCOL_VERSION = 1;
export const VIDEO_FRAME_HEADER_LENGTH = 20;
export const MAX_VIDEO_DELTA_BUFFERED_BYTES = 512 * 1024;
export const MAX_VIDEO_KEYFRAME_BUFFERED_BYTES = 1024 * 1024;
export const VIDEO_RECOVERY_DRAIN_BYTES = 128 * 1024;

export const USER_ID_LENGTH = 36;
export const STREAM_TYPE_LENGTH = 1;
export const MAX_USERNAME_BYTES = 128;
export const MAX_USER_LIST_ENTRIES = 255;
