# Pulse

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue)
![React](https://img.shields.io/badge/React-19-61dafb)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4.0-38bdf8)

**Pulse** is a high-performance, serverless audio meeting platform deployed as a **single Cloudflare Worker** at [`pulse.chames.dev`](https://pulse.chames.dev). It combines a Next.js App Router frontend (powered by **vinext** and **Workers Static Assets**) with a **Durable Objects** WebSocket server at `/ws` in one unified deployment managed by the **Cloudflare CLI (`cf`)**.

## 🚀 Features

- **📦 Single-Worker Full-Stack Deployment**: One Cloudflare Worker serves the web UI, static assets, and `/ws/*` Durable Object WebSocket streams on the same origin (`pulse.chames.dev`).
- **🎙️ Compressed Low-Latency Audio**: Uses native **WebCodecs Opus** (`48 kHz`, `20 ms` VoIP frames, DTX & in-band FEC) for **~93% bandwidth reduction** vs raw PCM, with automatic fallback to pure-TypeScript **IMA-ADPCM** (`16 kHz`, **~88% reduction**) and legacy **Int16 PCM**.
- **🤝 Dynamic Codec Negotiation**: The `MeetingRoom` Durable Object negotiates the highest common codec across connected peers, seamlessly downgrades when constrained/legacy clients join, and upgrades back when they leave.
- **🛡️ Packet Loss & Congestion Resilience**: Per-speaker decoding and Web Audio mixing with sequence tracking, packet loss concealment (PLC) for minor gaps, adaptive jitter buffering, and WebSocket send-buffer backpressure protection.
- **🖥️ Low-Latency WebCodecs Screen Sharing**: Hardware-accelerated **WebCodecs (`VideoEncoder` / `VideoDecoder`)** with room-level codec negotiation (`VP9` → `H.264` → `VP8` → `AV1` → tuned `MSE` fallback), static-frame skipping, on-demand keyframes for instant late joiners, selectable quality presets (`Text / Code`, `Balanced`, `Smooth`, `Low BW`), and an isolated `/ws?channel=video` WebSocket so video never stalls audio.
- **📊 Live Media Telemetry**: Built-in settings popover displaying active audio/video codecs, quality presets, live TX/RX kbps, estimated audio savings vs PCM, static frames skipped, and packet-loss counters.

## 🛠️ Technology Stack

- **Runtime & Deployment**: [Cloudflare Workers](https://workers.cloudflare.com/), [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/), [Durable Objects](https://developers.cloudflare.com/durable-objects/) (`MeetingRoom` using the **WebSocket Hibernation API** with zero-SQLite attachment state recovery), and [Cloudflare CLI (`cf`)](https://developers.cloudflare.com/cf/) with typed `cloudflare.config.ts`
- **Web Framework**: [vinext](https://github.com/cloudflare/vinext) (Next.js App Router on Vite 8 + `@cloudflare/vite-plugin`), React 19, TypeScript, Tailwind CSS 4
- **Audio Capture**: Web Audio API `AudioWorklet` (`20 ms` Float32 framing)
- **Audio Compression**:
  - **Primary**: Native [WebCodecs API](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) (`AudioEncoder` / `AudioDecoder` with Opus VoIP profile)
  - **Universal Fallback**: Pure-TypeScript self-contained 4-bit **IMA-ADPCM** (`16 kHz` wideband speech)
  - **Legacy Fallback**: Int16 PCM (framed `AUDIO_FRAME` and legacy unframed `AUDIO`)
- **Audio Playback**: Per-speaker Web Audio API mixer (`AudioContext` + adaptive jitter buffer + PLC)
- **Screen Sharing**:
  - **Primary**: Native WebCodecs (`VideoEncoder` / `VideoDecoder`, `latencyMode: "realtime"`, `<canvas>` rAF rendering) with static-frame skipping (`64×36` thumbnail diff), on-demand keyframes, and dedicated `/ws?channel=video` isolation
  - **Fallback**: Tuned `MediaRecorder` (`150 ms` timeslice, bitrate/FPS cap) + `MediaSource` with automatic buffer eviction
- **Testing**: Vitest (frontend audio modules) + `@cloudflare/vitest-plugin` (`workerd` Durable Object integration tests)

## 🏗️ Architecture & Audio Protocol

### Single-Worker Request Routing (`worker/index.ts`)
- **`/ws` & `/ws/*`**: Routed via `ctx.exports.MeetingRoom.getByName(roomName)` directly to the room's `MeetingRoom` Durable Object (`wss://pulse.chames.dev/ws/room/<roomId>`).
- **All other routes**: Delegated to `vinext/server/fetch-handler` with Workers Static Assets (`ASSETS`).

### Streaming Pipeline
1. **Capability Probing & Handshake**: On WebSocket connect to `/ws/room/<roomId>`, each client probes local WebCodecs `AudioEncoder` and `AudioDecoder` Opus support and sends `AUDIO_CAPABILITIES` immediately before `JOIN_REQUEST`.
2. **Room Negotiation (`MeetingRoom` DO)**: The Durable Object computes the highest-priority codec supported by every connected peer's decoder (`opus` → `adpcm-ima` → `pcm-int16`) and broadcasts `AUDIO_CONFIG`. Clients connecting without `AUDIO_CAPABILITIES` are detected deterministically as legacy PCM-only peers.
3. **Capture & Compression**: `public/audio-processor.js` emits `20 ms` `Float32Array` chunks over transferable buffers. The active encoder resamples if needed, compresses the frame, wraps it in a `14-byte` binary header (`STREAM_TYPES.AUDIO_FRAME`), and drops stale frames under WebSocket congestion (`bufferedAmount > 16 KB`).
4. **Edge Relay**: `MeetingRoom` forwards binary audio frames directly to all other connected sockets in the room.
5. **Per-Speaker Decode & Playback**: Receivers maintain an isolated decoder, `uint16` sequence tracker, and playback cursor per `userId`, handling out-of-order drops, 1–3 frame fade concealment (PLC), talkspurt resync on `KEYFRAME`, mid-call codec switches, and runtime codec-failure fallback renegotiation.

### Codec Comparison

| Priority | Codec | Sample Rate / Frame | Typical Wire Bandwidth | Savings vs Raw PCM (`705.6 kbps`) | Browser / Environment Support |
|---|---|---|---|---|---|
| 1 (Primary) | **Opus** (WebCodecs VoIP) | 48 kHz mono / 20 ms | **~52 kbps** active (lower w/ DTX) | **~93%** | Chrome/Edge, Firefox 130+, Safari 26+ (Secure Context) |
| 2 (Fallback) | **IMA-ADPCM** (Pure TS) | 16 kHz mono / 20 ms | **~85 kbps** active (DTX on silence) | **~88%** | Universal (older browsers, non-HTTPS LAN dev, zero WASM) |
| 3 (Legacy) | **Int16 PCM** | 44.1 kHz mono | ~706 kbps | Baseline (0%) | Backward compatibility with legacy Pulse clients |

### Binary Packet Framing

All WebSocket messages share a `37-byte` outer envelope: `[UserId (36B UTF-8 UUID)] [StreamType (1B)] [Payload]`.

- `STREAM_TYPES.AUDIO (1)`: Legacy unframed Int16LE PCM payload (`44.1 kHz`, mono).
- `STREAM_TYPES.AUDIO_FRAME (9)`: Self-describing `14-byte` header followed by compressed payload:
  ```text
  [0]      version (uint8 = 1)
  [1]      codecId (uint8: 0 = PCM_INT16, 1 = OPUS, 2 = ADPCM_IMA)
  [2]      flags (uint8 bitmask: 0x01 = KEYFRAME, 0x02 = DTX, 0x04 = FEC)
  [3]      channels (uint8: 1 or 2)
  [4..5]   sequence (uint16 LE)
  [6..9]   timestampMs (uint32 LE)
  [10..11] sampleRateDiv100 (uint16 LE, e.g. 480 = 48000 Hz, 160 = 16000 Hz)
  [12..13] sampleCount (uint16 LE, e.g. 960 or 320)
  [14..]   encoded audio payload
  ```
- `STREAM_TYPES.AUDIO_CAPABILITIES (10)` / `AUDIO_CONFIG (11)`: Audio capability announcement and room-negotiated audio configuration JSON.
- `STREAM_TYPES.VIDEO_FRAME (12)`: Self-describing `20-byte` header + optional codec description (`avcC`/`vpcC` on keyframes) + WebCodecs `EncodedVideoChunk` bytes (relayed over the dedicated `/ws/room/<roomId>?channel=video&userId=<uuid>` socket when open).
- `STREAM_TYPES.VIDEO_CAPABILITIES (13)` / `VIDEO_CONFIG (14)`: Video codec capability announcement and room-negotiated video mode/codec JSON (`vp9` → `h264` → `vp8` → `av1` → `mse`).
- `STREAM_TYPES.VIDEO_KEYFRAME_REQUEST (15)`: PLI-style on-demand keyframe request forwarded to the active sharer when a late joiner enters or a viewer recovers from packet loss.

## 📂 Project Structure

```bash
pulse/
├── cloudflare.config.ts              # Typed Cloudflare CLI (`cf`) Worker, DO & domain config
├── vite.config.ts                    # Vite 8 + vinext + @cloudflare/vite-plugin config
├── app/
│   ├── meeting/[mid]/page.tsx        # Meeting room page
│   ├── layout.tsx                    # Root layout
│   └── page.tsx                      # Landing / Join / Host page
├── components/
│   ├── audioHandler.tsx              # Dock controls & live audio telemetry popover
│   ├── Chat.tsx                      # Ephemeral text & image chat
│   ├── ScreenSharePlayer.tsx         # MediaSource screen share playback
│   └── constants.ts                  # Shared protocol & audio constants
├── hooks/
│   ├── useAudioController.ts         # Mic capture, encoding, playback & stats
│   ├── useMeetingSocket.ts           # Same-origin /ws WebSocket lifecycle & backpressure
│   └── useScreenShare.ts             # Screen share capture
├── modules/
│   ├── protocol.ts                   # Binary packet encoders & parsers
│   ├── audio/                        # Opus / IMA-ADPCM / PCM framing, codecs, receiver & tests
│   └── video/                        # WebCodecs screen-share framing, static-frame differ, encoder, receiver & tests
├── public/
│   └── audio-processor.js            # AudioWorklet capture processor (20 ms Float32 frames)
├── worker/
│   ├── index.ts                      # Unified Worker entry (/ws -> DO, rest -> vinext)
│   ├── wsEntry.ts                    # /ws router & MeetingRoom export
│   ├── meetingRoom.ts                # Hibernatable Durable Object room relay, dual-channel video isolation & codec negotiation
│   ├── audioNegotiation.ts           # Room audio codec intersection & fallback negotiation
│   ├── videoNegotiation.ts           # Room video codec intersection & fallback negotiation
│   ├── constants.ts                  # Worker stream type constants
│   └── __tests__/                    # Vitest + Cloudflare runtime DO integration tests
├── vitest.config.mts                 # Frontend test config
├── vitest.worker.config.mts          # Cloudflare Workers runtime test config
└── package.json
```

## ⚡ Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v22.18+)
- [Cloudflare CLI (`cf`)](https://developers.cloudflare.com/cf/) (`npm i -g cf` or local `npx cf`)
- Cloudflare Account

### Local Development

```bash
git clone https://github.com/chamesh2019/pulse.git
cd pulse
npm install

# Starts both the App Router UI and local /ws MeetingRoom Durable Object on http://localhost:3001
npm run dev
```

By default, WebSockets connect on the same origin to `ws://localhost:3001/ws/room/<roomId>` in dev and `wss://pulse.chames.dev/ws/room/<roomId>` in production. Set `NEXT_PUBLIC_API_URL` only if you want to override the WebSocket host.

## 🧪 Testing

```bash
# Run all tests (frontend audio suites + workerd Durable Object integration tests)
npm test

# Or run separately
npm run test:web
npm run test:worker
```

## 🚀 Deployment

Sign in with the Cloudflare CLI once, then build and deploy the unified Worker to `pulse.chames.dev`:

```bash
cf auth login

# Generate Worker runtime & binding types
npm run types

# Build into .cloudflare/output/v1/
npm run build

# Deploy Worker, static assets, MeetingRoom Durable Object & pulse.chames.dev custom domain
npm run deploy
```

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## 📄 License

This project is licensed under the MIT License.
