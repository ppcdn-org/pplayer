# pplayer

pplayer is the browser-side WebRTC playback/publishing SDK and test UI for PPCDN.

It connects to edge nodes using a play decision from ppcenter and can also establish direct P2P playback with a publisher. The client uses WebRTC receive statistics for adaptive bitrate (ABR), weak-network downgrades, audio-only fallback, and ICE transport fallback.

## Layout

```text
pplayer/
├── index.html / app.js / app.css   # Playback console
├── publish.html / publish.js       # Browser camera publishing page
├── sdk/pplayer-sdk.js              # Bundled ESM SDK (playback + publishing)
├── tests/                          # node --test unit tests
├── NIOES8001.jpeg                  # Static asset
└── package.json
```

`index.html` is the playback page and `publish.html` is the browser camera publishing page. Both load `sdk/pplayer-sdk.js` directly.

The SDK is a committed bundle; there is no separate frontend build step. Edit `sdk/pplayer-sdk.js` directly and update the `?v=` cache-busting version in the pages when changing it.

## Run locally

Any static HTTP server works (ES modules cannot be opened directly via `file://`):

```bash
npm run serve
# http://localhost:5177/
# http://localhost:5177/publish.html
```

You can also use `python -m http.server`, Nginx, Caddy, etc.

## Playback page

Open:

```text
http://localhost:5177/?appId=<appId>&streamName=<streamName>
```

Or use a signed playback link:

```text
?ppcenter=https://api.pp-cdn.org
&appId=<appId>
&streamName=<streamName>
&txTime=<txTime>
&txSecret=<txSecret>
&codec=h264
&p2p=1
```

A direct WHEP URL is also supported:

```text
?url=https://edge.example.com/<path>/whep
```

Playback routed by ppcenter and direct PPCDN preview URLs (`pp-cdn.org` and its subdomains) use `stun:stun.pp-cdn.org:3478` without WHEP `OPTIONS` discovery. Custom direct WHEP URLs still discover ICE servers and credentials from their endpoint.

Deploy ppcenter before updating pplayer to keep viewer P2P available. The first play request has no NAT probe ID. The player only probes if it wants P2P and ppcenter returns `p2pProbeRequired: true`, then sends the probe ID in a second request. If the flag is missing, the probe yields no ID, or the second request fails, playback uses the initial edge route.

Page controls:

| Control | Purpose |
| --- | --- |
| Start | Play the stream in the input |
| Exit | Full stop (closes WHEP/control WS; no warm session is kept) |
| Quality | `Auto (ABR)`, a specific resolution, or `Audio only` |
| P2P | Prefer direct P2P; fall back to edge automatically |
| Pause Video | Pause/resume the video track (`SET_MEDIA_STATE`) |
| Pause Audio | Pause/resume the audio track |
| Mute | Local mute only; does not affect the server |
| Snapshot | Download the current frame |
| Record | Record 60 seconds of WebM |
| Stats | Show/hide the statistics panel |

### Common URL parameters

| Parameter | Description |
| --- | --- |
| `appId` / `streamName` | Playback target; `streamName` may include `/h264` or `/hevc` |
| `ppcenter` | ppcenter address; defaults to `https://api.pp-cdn.org` |
| `txTime` / `txSecret` | Short-lived playback signature from ppcenter; never put appSecret in the browser |
| `url` | Direct WHEP URL (instead of appId/streamName) |
| `codec` | `h264` or `hevc`; auto-detected when omitted |
| `p2p` | `0`/`false` forces edge-only |
| `autoplay` | `0` disables autoplay |
| `initialHeight` | Initial target height (for example `360`); also used by client ABR |
| `bufferMs` | Local playout buffer target in milliseconds; default `200` |
| `tcpFallbackRttMs` | RTT threshold to re-measure a cached platform route on the next play, or retry custom WHEP over TCP when capacity is known; default `300` |
| `natProbe` | `0`/`false` disables the P2P NAT probe |
| `natProbeGraceMs` | Time allowed to gather and submit a requested NAT probe (default `800`) |
| `tokenCache` | `0`/`false` disables playback token caching |
| `catchupTargetMs` | Catch-up target latency; default `850` |
| `debug` | Enables detailed ICE/P2P/SDP debug logs |
| `p2ptrial=1` | Allows a visible P2P trial/fallback path (debug) |
| `p2psei=0` | Disables SEI timestamp reading on P2P |
| `telemetry` | `0`/`false` disables client telemetry upload |
| `telemetryUrl` | ppstat batch ingest URL, e.g. `https://stat.example.com/v1/telemetry/events` |

## SDK usage

### Playback

```js
import PPPlayer from './sdk/pplayer-sdk.js';

const player = await PPPlayer.create({
  container: '#player',
  onTracksInfo(tracks, activeId) {
    console.log('tracks', tracks, 'active', activeId);
  },
  onFrameTimestamp(timestampMs) {
    // OBS absolute timestamp / end-to-end delay measurement
  },
});

await player.play({
  stream: 'appId/streamName/h264',
  ppcenter: 'https://api.pp-cdn.org',
  p2p: true,
});

// Optional
await player.switch_quality('auto');       // or a track id
await player.pause_video(true);
await player.pause_audio(false);
await player.connect_p2p(false);
await player.show_statistics();

// Full stop
await player.destroy();
```

Common `PPPlayer.create()` options:

| Option | Description |
| --- | --- |
| `container` | CSS selector or DOM Element |
| `width` / `height` / `aspectRatio` / `fit` | Player layout |
| `controls` | Set `false` to hide built-in controls |
| `onTracksInfo` | Track/layer change callback |
| `onPlaybackLag(whepUrl, durationMs)` | A playback stall of at least 2000 ms has ended or triggered recovery. `whepUrl` may be unavailable on P2P |
| `onFrameTimestamp` | Decoded frame timestamp callback |
| `onReady` | Initialization callback |
| `natProbe` / `natProbeGraceMs` / `tokenCache` | SDK configuration overrides |

`play()` accepts:

```js
{
  stream: 'appId/streamName[/h264|/hevc]',
  appId, streamName, codec,
  url: 'https://.../whep',
  ppcenter, p2p, txTime, txSecret,
  quality: 'auto' | trackId | '1080p',
}
```

Main methods:

| Method | Description |
| --- | --- |
| `play(options)` | Start playback |
| `preconnect(options)` | Warm up WHEP/ICE, then reuse it in `play` |
| `exit({ force })` | `force: true` fully stops; the default may keep a warm session |
| `switch_quality(target)` | `auto`, a track id, or the audio track |
| `connect_p2p(enabled)` | Reconnect as P2P/edge |
| `pause_video` / `resume_video` | Pause/resume video |
| `pause_audio` / `resume_audio` | Pause/resume audio |
| `mute` / `unmute` | Local mute |
| `snapshot()` | Returns an image Blob |
| `record()` | Start/stop a 60s recording |
| `fullscreen()` | Fullscreen |
| `show_statistics()` / `hide_statistics()` | Statistics panel |
| `get_tracks()` | Current tracks |
| `get_state()` | `playing/path/videoPaused/audioPaused/muted/recording/quality/p2p/tracks` |
| `set_viewport()` / `get_viewport()` | Layout |
| `destroy()` | Stop and unmount the player |

### Publishing

```js
import { BrowserPublisher } from './sdk/pplayer-sdk.js';

const publisher = new BrowserPublisher({
  ppcenter: 'https://api.pp-cdn.org',
  token: '<JWT>',
  appId: 'appId',
  streamName: 'streamName',
  codec: 'h264',          // null = auto; vp8 is fallback-only
  simulcast: false,
  seiTimestamps: true,
  p2p: true,
  onState(state, detail) { console.log(state, detail); },
});

const decision = await publisher.start();
video.srcObject = publisher.stream;

await publisher.switchCamera();
await publisher.stop();
```

The publishing page uses a JWT from the console and never uses appSecret in the browser. P2P publishing requires a NAT probe; the SDK runs it automatically. If it fails, publishing still works through the edge/relay.

## Playback behavior

### ABR

Auto ABR evaluates real playback on the active WebRTC connection about once a second. It uses decoded FPS, freezes, jitter-buffer output and RTT. TCP also checks whether buffer delay keeps growing; UDP also checks RTP loss. Download tests and receiver bandwidth estimates do not drive quality decisions.

- On platform WHEP, Auto requests the last healthy layer for this stream, clamped to 720p–1080p, or 720p by default. Explicit Auto startup height hints use the same range. Available source layers and server quality limits still apply. This does not cap manual picks or in-session ABR. Allow about four seconds for samples to settle after startup and a connection or layer change.
- About three continuous seconds of corroborated FPS below 24, no decoded output or freezing drops one rung. A freeze lasting over five seconds can skip to the lowest video layer (360p on the standard ladder); another heavy freeze there moves to audio only.
- After 25 healthy seconds, try one higher rung. Confirm after about 15 seconds of actual playback. If negotiation fails, the new layer never renders, or playback is still unhealthy, roll back to the previous rung. The 1080p -> 1440p step additionally requires 120 continuous healthy seconds with a 120-second average decoded FPS of at least 28. Consecutive failed trials wait 90 seconds, 3 minutes and then 10 minutes before retrying.
- `RTT (media) > 800ms` blocks upgrades and latches for 5 seconds; an active upgrade trial rolls back on high RTT.
- A manual layer selection always wins over automatic ABR (the low-battery 720p cap still applies).
- On low battery (`navigator.getBattery()`, not charging, level ≤20%), the maximum layer is capped at **720p**. A higher current layer is downgraded; the cap is removed when charging or when the level recovers. Video is not paused just because of low battery.
- Manual selection, pauses and hidden tabs do not contribute to auto decisions. Audio-only reached by Auto can try video recovery after healthy audio.

### ICE / transport

- Platform WHEP starts with the protocol selected for the requested video layer (Auto defaults to 720p). Custom WHEP keeps its existing discovery and fallback.
- On platform WHEP, 720p and above use TCP; lower video and audio-only use UDP. A failure retries the same protocol for the same layer, even if the edge offers the other protocol. Custom WHEP retains its existing fallback and retry budget.
- Automatic ABR switches apply the transport policy too, renegotiating the current WHEP session when the target rung crosses the 720p boundary. The pending layer switch is replayed after the replacement session reports its tracks.
- A control WebSocket failure does not restart media. Control retries with capped exponential backoff until a fresh track snapshot arrives, the WHEP session is replaced, or playback stops.

### Background, audio, and visibility

- While the page is hidden, hidden time is not counted as a video stall. The shared media element is not paused, so audio can continue in the background.
- When the page becomes visible again, the browser/playback path resumes rendering. Heavy lag or a P2P disconnect can trigger audio-only or an edge fallback.
- Audio-only fallback shows the last frame as a cover so the player area does not go black.
- If the browser pauses an already-playing video unexpectedly (for example iOS Low Power Mode), the player keeps the same WebRTC session and retries `play()` automatically on the existing media element. If the browser rejects `play()` with `NotAllowedError`, the player draws decoded WebRTC video frames on a canvas instead (iOS 18+ `MediaStreamTrackProcessor`), so muted video keeps playing without a timer-generated gesture; the next touch or key switches back to native `<video>` playback for audio. If canvas rendering is unavailable, a tap-to-play overlay waits for a gesture. Explicit pauses, audio-only mode, and parked sessions are left alone.

## Telemetry

pplayer can upload versioned QoE events to the independent **ppstat** service
(`POST /v1/telemetry/events` in the `ppstat` repository). Uploads are batched
off the playback path and disabled unless `telemetryUrl` is configured.

Events emitted in v1: `session_start`, `first_frame`, `session_stop`,
`abr_switch`, `rebuffer`, `audio_only`, and `ice_transport`. The event contract
is documented in `ppstat/docs/telemetry-spec.md`.

```js
const player = await PPPlayer.create({
  container: '#player',
  telemetryUrl: 'https://stat.example.com/v1/telemetry/events',
});
```

or use `?telemetryUrl=...`; `?telemetry=0` disables it.

Batches retain their original stream, session and event IDs across retries.
Network errors, HTTP 429 and 5xx are retried with backoff. HTTP 401 drops the
rejected batch and refreshes the viewer token for future events. Page unload
uses best-effort beacon delivery.

## Statistics panel

Statistics come from `RTCPeerConnection.getStats()` and `requestVideoFrameCallback`. Common fields:

- Path: `edge-node` / `p2p`
- `RTT (media)`: RTCP RTT of the selected ICE candidate pair (not the TimeSync RTT)
- Loss, bitrate, resolution, active layer
- Decoded FPS (the panel shows a time-weighted average of the last 5 seconds, starting after about 3 seconds of playback), source FPS, arrival FPS
- Jitter buffer and end-to-end delay
- Audio/video pause state

For weak-network debugging, use `RTT (media)`, loss, and FPS. Chrome DevTools 3G throttling mainly affects HTTP/WebSocket and **does not necessarily throttle WebRTC UDP media**. To validate ABR/ICE, use a router or Linux gateway with `tc netem` for real latency, loss, and bandwidth limits.

## Tests

```bash
node --test tests/*.test.js
```

The tests cover ABR up/down switches, audio-only fallback, RTT limits, low-battery caps, ICE fallback policy, quality-based ICE routing, and related behavior.

## Deployment

pplayer is a set of static files:

- Deploy `index.html`, `app.js`, `app.css`, `publish.html`, `publish.js`, `sdk/pplayer-sdk.js`, etc. to an HTTPS static site.
- After changing the SDK, update the `?v=` version in `index.html` / `publish.html` and in `app.js` / `publish.js` to avoid stale browser caches.
- Never commit or expose tokens, appSecret, or private keys. Playback signatures are generated by ppcenter; publishing uses a short-lived JWT.
- Playback depends on browser WebRTC and H264/HEVC decoding. iOS Safari, browsers without the Battery Status API, and autoplay restrictions have platform-specific behavior.

## Troubleshooting

- **`no healthy edge is available` / 503**: ppcenter has no healthy edge; check edge health.
- **404**: The selected codec path does not exist; try another `codec` or remove `/h264`/`/hevc`.
- **Control WS disconnected**: The WHEP session may need to renegotiate; the SDK reconnects automatically and logs `waiting for WHEP to re-negotiate`.
- **No frames**: Check ICE/UDP/TCP, NAT, HTTPS, CORS, and browser decoding. Open the statistics panel and `?debug=verbose` logs.
- **Frequent switches on a weak link**: Reproduce with real link throttling and watch `RTT (media)`, loss, and FPS. Adjust `?bufferMs` or server layer bitrates if needed.
# pplayer

正式播放器的 Edge WebRTC ICE/ABR 策略：

- 720p 及以上质量使用 ICE-TCP，低于 720p 使用 ICE-UDP；起播和自动切档共用同一策略。
- 启动 UDP/TCP race 只有在 TCP RTT 小于 UDP RTT 的 20% 时选择 TCP。
- 通过 selected candidate pair 记录 IPv4/IPv6、host/srflx/relay、协议、relay protocol 和 RTT。
- 直连 ICE 持续高 RTT 时优先执行 TURN/TLS:443 relay-only 重协商；TURN 失败后回到现有 transport/ABR 降级状态机。
- 每次 selected pair、质量、transport restart 和 TURN fallback 都写入 `[ICE]`/`[PP-ABR]` 日志和 telemetry，便于 console log 分析。

浏览器不能在已连接的 `RTCPeerConnection` 中直接强制切换到指定的 IPv4/IPv6 直连 pair。播放器记录策略首选与实际 selected pair；只有 TURN fallback 通过 `iceTransportPolicy=relay` 和重协商强制执行。
