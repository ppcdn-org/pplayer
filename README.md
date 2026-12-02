# pplayer

pplayer 是 PPCDN 的浏览器端 WebRTC 播放/推流 SDK 与测试页面。

它通过 ppcenter 的播放决策连接 edge 节点，也支持与发布端建立 P2P 直连；客户端根据 WebRTC 接收统计做自适应码率（ABR）、弱网降级、音频兜底和 ICE 传输回退。

## 目录

```text
pplayer/
├── index.html / app.js / app.css   # 播放控制台
├── publish.html / publish.js       # 浏览器推流页面
├── sdk/pplayer-sdk.js              # 已打包的 ESM SDK（播放 + 推流）
├── tests/                          # node --test 单元测试
├── NIOES8001.jpeg                  # 静态资源
└── package.json
```

`index.html` 是播放页面，`publish.html` 是网页摄像头推流页面；两者都直接引用 `sdk/pplayer-sdk.js`。

SDK 是提交在仓库里的 bundle，没有单独的前端构建步骤。修改 SDK 时直接改 `sdk/pplayer-sdk.js`，然后同步更新页面里的 `?v=` 版本号。

## 本地运行

需要任意静态 HTTP 服务（ES Module 不能直接通过 `file://` 打开）：

```bash
npm run serve
# http://localhost:5177/
# http://localhost:5177/publish.html
```

也可以使用 `python -m http.server`、Nginx、Caddy 等。

## 播放页面

打开：

```text
http://localhost:5177/?appId=<appId>&streamName=<streamName>
```

或使用带签名的播放链接：

```text
?ppcenter=https://api.pp-cdn.org
&appId=<appId>
&streamName=<streamName>
&txTime=<txTime>
&txSecret=<txSecret>
&codec=h264
&p2p=1
```

也支持直接播放 WHEP URL：

```text
?url=https://edge.example.com/<path>/whep
```

页面按钮：

| 控件 | 作用 |
| --- | --- |
| Start | 按输入框播放 |
| Exit | 完整停止（关闭 WHEP/控制 WS，不保留热会话） |
| Quality | `Auto (ABR)`、具体分辨率或 `Audio only` |
| P2P | 优先 P2P 直连，失败自动回 edge |
| Pause Video | 暂停/恢复视频轨（控制面 `SET_MEDIA_STATE`） |
| Pause Audio | 暂停/恢复音频轨 |
| Mute | 本地静音，不影响服务端 |
| Snapshot | 下载当前帧 |
| Record | 录制 60 秒 WebM |
| Stats | 显示/隐藏统计面板 |

### 常用 URL 参数

| 参数 | 说明 |
| --- | --- |
| `appId` / `streamName` | 播放目标；`streamName` 后可带 `/h264`、`/hevc` |
| `ppcenter` | ppcenter 地址，默认 `https://api.pp-cdn.org` |
| `txTime` / `txSecret` | ppcenter 生成的短期播放签名，不能把 appSecret 放进浏览器 |
| `url` | 直接 WHEP URL（可代替 appId/streamName） |
| `codec` | `h264` 或 `hevc`；不填则自动探测 |
| `p2p` | `0`/`false` 强制 edge-only |
| `autoplay` | `0` 禁止自动播放 |
| `initialHeight` | 初始目标高度（例如 `360`），客户端 ABR 也会参考 |
| `bufferMs` | 本地 playout buffer，默认 `50` |
| `tcpFallbackRttMs` | 启动阶段 UDP RTT 超过该值尝试 TCP，默认 `300` |
| `natProbe` | `0`/`false` 禁用 P2P NAT 探测 |
| `natProbeGraceMs` | 等待 NAT 探测的宽限时间 |
| `tokenCache` | `0`/`false` 禁止播放 token 缓存 |
| `catchupTargetMs` | 追帧目标延迟，默认 `850` |
| `debug` | 输出更详细的 ICE/P2P/SDP 调试日志 |
| `p2ptrial=1` | 允许可见的 P2P 试用/回退路径（调试用） |
| `p2psei=0` | 关闭 P2P 的 SEI 时间戳读取 |

## SDK 用法

### 播放

```js
import PPPlayer from './sdk/pplayer-sdk.js';

const player = await PPPlayer.create({
  container: '#player',
  onTracksInfo(tracks, activeId) {
    console.log('tracks', tracks, 'active', activeId);
  },
  onFrameTimestamp(timestampMs) {
    // OBS 绝对时间戳 / 端到端延迟测量
  },
});

await player.play({
  stream: 'appId/streamName/h264',
  ppcenter: 'https://api.pp-cdn.org',
  p2p: true,
});

// 可选
await player.switch_quality('auto');       // 或具体 track id / 'Audio only' 的 id
await player.pause_video(true);
await player.pause_audio(false);
await player.connect_p2p(false);
await player.show_statistics();

// 完整停止
await player.destroy();
```

`PPPlayer.create()` 常用选项：

| 选项 | 说明 |
| --- | --- |
| `container` | CSS selector 或 DOM Element |
| `width` / `height` / `aspectRatio` / `fit` | 播放器布局 |
| `controls` | `false` 时隐藏 SDK 自带控件 |
| `onTracksInfo` | 轨道/码率层变化回调 |
| `onFrameTimestamp` | 解码帧时间戳回调 |
| `onReady` | 初始化完成回调 |
| `natProbe` / `natProbeGraceMs` / `tokenCache` | 传给 SDK 配置 |

`play()` 接受：

```js
{
  stream: 'appId/streamName[/h264|/hevc]',
  appId, streamName, codec,
  url: 'https://.../whep',
  ppcenter, p2p, txTime, txSecret,
  quality: 'auto' | trackId
}
```

主要方法：

| 方法 | 说明 |
| --- | --- |
| `play(options)` | 播放 |
| `preconnect(options)` | 预热 WHEP/ICE，随后 `play` 复用 |
| `exit({ force })` | `force: true` 完整停止；默认可能保留热会话 |
| `switch_quality(target)` | `auto`、track id 或音频层 |
| `connect_p2p(enabled)` | 重连为 P2P/edge |
| `pause_video` / `resume_video` | 视频暂停/恢复 |
| `pause_audio` / `resume_audio` | 音频暂停/恢复 |
| `mute` / `unmute` | 本地静音 |
| `snapshot()` | 返回图片 Blob |
| `record()` | 开始/停止 60s 录制 |
| `fullscreen()` | 全屏 |
| `show_statistics()` / `hide_statistics()` | 统计面板 |
| `get_tracks()` | 当前轨道列表 |
| `get_state()` | `playing/path/videoPaused/audioPaused/muted/recording/quality/p2p/tracks` |
| `set_viewport()` / `get_viewport()` | 布局 |
| `destroy()` | 停止并卸载播放器 |

### 推流

```js
import { BrowserPublisher } from './sdk/pplayer-sdk.js';

const publisher = new BrowserPublisher({
  ppcenter: 'https://api.pp-cdn.org',
  token: '<JWT>',
  appId: 'appId',
  streamName: 'streamName',
  codec: 'h264',          // null 为自动，vp8 仅兜底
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

推流页面使用控制台登录后的 JWT，不会在浏览器中使用 appSecret。P2P 推流需要 NAT 探测，SDK 会自动探测；失败时仍可走 edge/中继。

## 播放行为

### ABR

ABR 决策完全在客户端，使用 WebRTC 接收侧统计（丢包、FPS、RTT、到达帧率、可选接收容量），服务端只执行 `SELECT_LAYER`。

- 启动 warmup 约 15 秒；层切换后等待 settle。
- 升档逐级进行，有 trial 观察期和退避；连续失败会指数退避。
- 降档一次可跨两级（例如 1440→720、1080→360）。
- 最低视频层仍不可用时进入 `audio only`；音频恢复健康后自动尝试回视频。
- 硬解码卡死（在收流但 `fps=0`）会计入坏媒体，而不是无限等待。
- 切层时等待目标分辨率真正上屏；期间不把“还没渲染”误判为卡顿。最长等待 30 秒。
- `RTT (media) > 800ms` 时禁止升档，并锁 5 秒；高 RTT 升档 trial 会回滚。
- 手动选择层级始终优先于自动 ABR。
- 设备低电量（`navigator.getBattery()`，未充电且电量 ≤20%）时最高层限制为 **720p**；当前高于 720p 会降档，恢复充电或电量回升后解除。视频不会因低电量主动暂停。
- 视频长时间卡顿（约 5 秒）会进入音频兜底；后台标签页的隐藏时间不算视频卡顿。

### ICE / 传输

- 默认 UDP 优先，edge 的 TCP candidate 会被筛掉，只有需要时才使用 TCP。
- UDP 连不上时尝试 edge 的 TCP；TCP 连不上时回退 UDP。
- 为避免死循环，transport 切换最多 **2 次**；稳定连接 15 秒后重置切换预算。
- 记住上次成功连接的传输方式，下一次连接优先使用；记录在
  `localStorage["pplayer.iceTransport.v1"]`，有效期 **30 分钟**。
- 媒体 RTT > 2 秒会主动用 TCP 重新协商当前 WHEP 会话（连续 2 个 1Hz 采样确认）。
- 启动阶段 UDP RTT 高且接收容量足够时也可能尝试 TCP。

### 后台、音频与可见性

- 页面隐藏时 SDK 不把隐藏时间当作视频卡顿，也不会暂停共享 media element，音频可以继续在后台播放。
- 回到前台后由浏览器/播放路径继续渲染；重卡顿或 P2P 断开时会进入音频兜底或回 edge。
- 音频兜底会保留最后一帧封面，避免播放器区域变黑。

## 统计面板

统计来自 `RTCPeerConnection.getStats()` 和 `requestVideoFrameCallback`，常见字段：

- 路径：`edge-node` / `p2p`
- `RTT (media)`：选中 ICE candidate pair 的 RTCP RTT（不是 TimeSync RTT）
- 丢包率、码率、分辨率、当前层
- 解码 FPS、源 FPS、到达 FPS
- jitter buffer、端到端延迟
- 音频/视频暂停状态

排查弱网时以 `RTT (media)`、丢包和 FPS 为准。Chrome DevTools 的 3G 节流主要影响 HTTP/WebSocket，**不一定限制 WebRTC UDP 媒体**；要验证 ABR/ICE，建议用路由器或 Linux 网关的 `tc netem` 做真实链路限速/丢包/延迟。

## 测试

```bash
node --test tests/*.test.js
```

当前测试覆盖 ABR 升降档、音频兜底、RTT 限制、低电量上限、ICE 回退策略等。

## 部署

pplayer 是纯静态资源：

- 将 `index.html`、`app.js`、`app.css`、`publish.html`、`publish.js`、`sdk/pplayer-sdk.js` 等部署到 HTTPS 静态站点。
- SDK 修改后同步更新 `index.html` / `publish.html` 以及 `app.js` / `publish.js` 中的 `?v=` 版本号，避免浏览器缓存旧 bundle。
- 生产环境不要提交或暴露 token、appSecret、私钥；播放签名由 ppcenter 生成，推流使用短期 JWT。
- 播放能力依赖浏览器 WebRTC、H264/HEVC 解码；iOS Safari、无 Battery Status API 的浏览器、受限自动播放策略会有平台差异。

## 常见问题

- **`no healthy edge is available` / 503**：ppcenter 没有可用 edge，检查边缘健康。
- **404**：当前 codec 路径不存在，尝试切换 `codec` 或去掉 `/h264`、`/hevc`。
- **WS 控制通道断开**：WHEP 会话可能需要重新协商；SDK 会自动重连，日志会显示 `waiting for WHEP to re-negotiate`。
- **一直无画面**：检查 ICE/UDP/TCP、NAT、HTTPS、CORS、浏览器解码能力，并打开统计面板和 `?debug` 日志。
- **弱网下频繁切层**：用真实链路限速复现，观察 `RTT (media)`、丢包、FPS；必要时调整 `?bufferMs` 或服务端码率层。
