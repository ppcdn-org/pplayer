import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');

function readSection(start, end, offset = 0) {
    const from = sdk.indexOf(start, offset);
    const to = sdk.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return sdk.slice(from, to);
}

const stunCode = sdk.match(/^const PLATFORM_STUN_URL = .*;$/m)[0];
const edgeDecision = { mode: 'edge-only', edgeStreamUrl: 'https://edge.example/app/main' };
const viewerConfig = {
    ppcenter: 'https://center.example', appId: 'app', streamName: 'main',
    txTime: 'time', txSecret: 'secret', clientId: 'viewer', natProbeId: 'stale-link-id',
};

function routeFixture({ flag, wantP2P = true, candidate = true, allocate, holdProbe = false, link } = {}) {
    const requests = [];
    const plays = [];
    const peers = [];
    const timers = new Map();
    const fixture = { requests, plays, peers, timers };
    const context = {
        URL, AbortController, readerGeneration: 1, statsContainer: {}, manualStream: null,
        playRequestAbortController: null, sdkConfig: () => ({}), natProbeGraceMs: 800,
        shouldAttemptP2P: () => wantP2P, startupMark() {}, startupTrace: null,
        playbackDebugLog() {}, edgeNodeNameFromDecision() {},
        clearViewerTokenCache() {}, reportPlayOutcome: () => assert.fail('Should not report failed playback'),
        startPlaybackFromDecision: decision => plays.push(decision),
        console: { log() {}, warn() {}, error() {} },
        setTimeout(callback, delay) {
            const timer = Symbol();
            timers.set(timer, { callback, delay });
            return timer;
        },
        clearTimeout(timer) { timers.delete(timer); },
        RTCPeerConnection: class {
            constructor(config) { this.config = config; peers.push(this); }
            createDataChannel() {}
            async createOffer() { return {}; }
            async setLocalDescription() {
                if (!holdProbe) this.onicecandidate({ candidate: candidate ? {
                    type: 'srflx', address: '192.0.2.1', port: 5000,
                } : null });
            }
            close() { this.closed = true; }
        },
        async fetch(url, { body, signal, headers }) {
            const path = new URL(url).pathname;
            const data = JSON.parse(body);
            requests.push({ path, data, signal, headers });
            if (path === '/v1/play/link') return link(data);
            if (path === '/v1/nat/probe') return { ok: true, json: async () => ({ probeId: 'fresh-id' }) };
            if (data.natProbeId) return allocate();
            return { ok: true, json: async () => ({ ...edgeDecision, p2pProbeRequired: flag }) };
        },
    };
    const start = runInNewContext(`
        ${stunCode}
        let playOutcomeReported, playOutcomeCondition, playStartedAt, firstFrameAt,
            activePlayConfig, playReportIpv4, activeEdgeNodeName;
        const viewerTokenCache = new Map();
        const TOKEN_CACHE_MARGIN_MS = 30000;
        ${readSection('function tokenCacheKey(', 'function clearViewerTokenCache(')}
        ${readSection('async function mintViewerToken(', 'function newClientId(')}
        ${readSection('async function requestPlayDecision(', 'exports["parsePlayRequest"]')}
        ${readSection('async function gatherNatProbe(', 'exports["gatherNatProbe"]')}
        ${readSection('async function startFromPpcenter(', '// edgeStreamUrl is ppcenter')}
        startFromPpcenter;
    `, context);
    return {
        ...fixture,
        start: (config = viewerConfig) => start(config, 1),
        stop: () => context.playRequestAbortController.abort(),
        supersede: () => { context.readerGeneration++; },
    };
}

test('cold play uses one combined request; cached token uses one authenticated decision', async () => {
    const player = routeFixture({ link: () => ({ ok: true, json: async () => ({
        txTime: 'minted-time', txSecret: 'minted-secret', decision: edgeDecision,
    }) }) });
    const config = { ...viewerConfig, txTime: '', txSecret: '', codec: 'hevc' };
    await player.start(config);
    assert.deepEqual(player.requests.map(r => r.path), ['/v1/play/link']);
    assert.equal(player.requests[0].data.decision.codec, 'hevc');
    assert.equal(player.plays.length, 1);
    await player.start(config);
    assert.deepEqual(player.requests.map(r => r.path), ['/v1/play/link', '/v1/play/requests']);
    assert.equal(player.requests[1].headers.Authorization, 'Bearer app:minted-time:minted-secret');
});

test('legacy token-only response falls back to the authenticated decision request', async () => {
    const player = routeFixture({ link: () => ({ ok: true, json: async () => ({ txTime: 'time', txSecret: 'secret' }) }) });
    await player.start({ ...viewerConfig, txTime: '', txSecret: '' });
    assert.deepEqual(player.requests.map(r => r.path), ['/v1/play/link', '/v1/play/requests']);
    assert.equal(player.plays.length, 1);
});

test('a cold route that is not ready falls back to token-only and authenticated retry', async () => {
    const player = routeFixture({ link: data => data.decision
        ? { ok: false, status: 503, json: async () => ({ code: 'no_edge_available' }) }
        : { ok: true, json: async () => ({ txTime: 'time', txSecret: 'secret' }) } });
    await player.start({ ...viewerConfig, txTime: '', txSecret: '' });
    assert.deepEqual(player.requests.map(r => r.path), ['/v1/play/link', '/v1/play/link', '/v1/play/requests']);
    assert.equal(player.plays.length, 1);
});

test('combined decision can request NAT using the token minted in the same response', async () => {
    const player = routeFixture({
        link: () => ({ ok: true, json: async () => ({ txTime: 'time', txSecret: 'secret', decision: { ...edgeDecision, p2pProbeRequired: true } }) }),
        allocate: () => ({ ok: true, json: async () => edgeDecision }),
    });
    await player.start({ ...viewerConfig, txTime: '', txSecret: '' });
    assert.deepEqual(player.requests.map(r => r.path), ['/v1/play/link', '/v1/nat/probe', '/v1/play/requests']);
    assert.ok(player.requests.slice(1).every(r => r.headers.Authorization === 'Bearer app:time:secret'));
});

test('no viewer NAT traffic without an explicit true gate and P2P preference', async () => {
    for (const [flag, wantP2P] of [[undefined, true], [false, true], ['true', true], [true, false]]) {
        const player = routeFixture({ flag, wantP2P });
        await player.start();
        assert.equal(player.requests.length, 1);
        assert.equal(player.requests[0].path, '/v1/play/requests');
        assert.equal('natProbeId' in player.requests[0].data, false);
        assert.deepEqual(player.requests[0].data.capabilities, wantP2P ? ['whep', 'p2p-h264-opus'] : ['whep']);
        assert.equal(player.peers.length, 0);
        assert.equal(player.plays[0].edgeStreamUrl, edgeDecision.edgeStreamUrl);
    }
});

test('viewer sends an authenticated probe and a second decision with its ID only after the gate', async () => {
    const allocation = { ...edgeDecision, mode: 'p2p-connect', p2p: {
        sessionId: 'session', signalUrl: 'wss://center.example/signal', token: 'signal-token',
        raceWindowMs: 500, connectTimeoutMs: 3000,
    } };
    const player = routeFixture({ flag: true, allocate: () => ({ ok: true, json: async () => allocation }) });
    await player.start();
    const [first, probe, second] = player.requests;
    assert.deepEqual(player.requests.map(request => request.path), ['/v1/play/requests', '/v1/nat/probe', '/v1/play/requests']);
    assert.equal('natProbeId' in first.data, false);
    assert.equal(first.signal, second.signal);
    assert.ok(player.requests.every(request => request.headers.Authorization === 'Bearer app:time:secret'));
    assert.ok(player.requests.every(request => request.data.clientId === 'viewer' && request.data.streamName === 'main'));
    assert.equal(probe.data.kind, 'player');
    assert.equal(second.data.natProbeId, 'fresh-id');
    assert.deepEqual(Array.from(player.peers[0].config.iceServers, server => server.urls), ['stun:stun.pp-cdn.org:3478']);
    assert.ok(player.peers[0].closed);
    assert.deepEqual(player.plays, [allocation]);
    assert.equal(player.timers.size, 0);
});

test('missing viewer NAT candidate or failed allocation keeps the first edge decision', async () => {
    for (const candidate of [false, true]) {
        const player = routeFixture({ flag: true, candidate, allocate: () => ({ ok: false, status: 503 }) });
        await player.start();
        assert.equal(player.requests.length, candidate ? 3 : 1);
        assert.equal(player.plays.length, 1);
        assert.equal(player.plays[0].edgeStreamUrl, edgeDecision.edgeStreamUrl);
        assert.equal(player.timers.size, 0);
    }
});

test('viewer probe timeout falls back, while stopping cancels the probe without playing', async () => {
    for (const stop of [false, true]) {
        const player = routeFixture({ flag: true, holdProbe: true });
        const started = player.start();
        await new Promise(setImmediate);
        assert.equal(player.peers.length, 1);
        if (stop) player.stop();
        else [...player.timers.values()].find(timer => timer.delay === 800).callback();
        await started;
        assert.deepEqual(player.requests.map(request => request.path), ['/v1/play/requests']);
        assert.ok(player.peers[0].closed);
        assert.equal(player.timers.size, 0);
        assert.equal(player.plays.length, stop ? 0 : 1);
    }
});

test('an allocation response cannot start playback after stop or a generation change', async () => {
    for (const cancel of ['stop', 'supersede']) {
        let resolveAllocation;
        const player = routeFixture({ flag: true, allocate: () => new Promise(resolve => { resolveAllocation = resolve; }) });
        const started = player.start();
        await new Promise(setImmediate);
        assert.equal(player.requests.length, 3);
        player[cancel]();
        if (cancel === 'stop') assert.equal(player.requests[2].signal.aborted, true);
        resolveAllocation({ ok: true, json: async () => edgeDecision });
        await started;
        assert.deepEqual(player.plays, []);
    }
});

test('only direct PPCDN WHEP hosts are recognized as platform previews', () => {
    const classify = runInNewContext(`
        ${readSection('function isPlatformWhepUrl(', '// True when the text is a URL')}
        isPlatformWhepUrl;
    `, { URL });
    assert.equal(classify('https://edge-1.edge.pp-cdn.org/app/main/hevc/whep'), true);
    assert.equal(classify('https://edge-1.edge.pp-cdn.org.example.com/app/main/whep'), false);
    assert.equal(classify('https://notpp-cdn.org/app/main/whep'), false);
});

test('P2P viewer and browser publisher exchange SDP and ICE using fixed STUN', async () => {
    const [Viewer, Publisher] = [
        ['/playback-paths.mjs', 'exports["EdgeWHEPPath"]', 'P2PPlaybackPath'],
        ['/p2p-answerer.mjs', 'exports["P2PAnswerer"]', 'P2PAnswerer'],
    ].map(([module, end, name]) => runInNewContext(`
        ${stunCode}
        ${readSection('function iceCandidateTransport', end, sdk.indexOf(`__modules["${module}"]`))}
        ${name};
    `, { URLSearchParams, playbackDebug: false }));
    class Socket {
        constructor(url, protocols) { Object.assign(this, { url, protocols, sent: [] }); }
        send(data) { this.sent.push(JSON.parse(data)); }
        receive(message) { return this.onmessage({ data: JSON.stringify(message) }); }
    }
    class Peer {
        constructor(config) { this.config = config; }
        addTransceiver() {}
        getTransceivers() { return []; }
        async createOffer() { return { type: 'offer', sdp: 'offer-sdp' }; }
        async createAnswer() { return { type: 'answer', sdp: 'answer-sdp' }; }
        async setLocalDescription() {}
        async setRemoteDescription(description) { this.remoteDescription = description; }
        async addIceCandidate(candidate) { this.remoteCandidate = candidate; }
    }
    const session = { sessionId: 'session', signalUrl: 'wss://example.com/signal', token: 'token',
        stunServers: ['stun:ignored.example:3478'] };
    const options = { session, WebSocketClass: Socket, PeerConnectionClass: Peer };
    const player = new Viewer({ ...options, insertableStreams: true });
    const sender = new Publisher({ ...options, mediaStream: { getTracks: () => [] }, onError: assert.fail });
    player.start({ onFailed: assert.fail });
    sender.start();
    await player.ws.receive({ type: 'ready' });
    const [offer] = player.ws.sent;
    assert.equal(offer.type, 'offer');
    sender.ws.receive(offer);
    await new Promise(setImmediate);
    const [answer] = sender.ws.sent;
    assert.equal(answer.type, 'answer');
    await player.ws.receive(answer);
    const senderPeer = sender.peers.get(session.sessionId).pc;
    assert.equal(senderPeer.remoteDescription.sdp, 'offer-sdp');
    assert.equal(player.pc.remoteDescription.sdp, 'answer-sdp');
    assert.equal(player.pc.config.encodedInsertableStreams, true);
    const candidate = { candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ srflx' };
    for (const [ws, local, remote, peer] of [[player.ws, player.pc, sender.ws, senderPeer],
        [sender.ws, senderPeer, player.ws, player.pc]]) {
        assert.deepEqual(Array.from(ws.protocols), ['ppcdn-p2p-v1', 'ppcdn-token.token']);
        assert.deepEqual(Array.from(local.config.iceServers, server => server.urls), ['stun:stun.pp-cdn.org:3478']);
        local.onicecandidate({ candidate: { ...candidate, toJSON: () => candidate } });
        const message = ws.sent.at(-1);
        assert.equal(message.type, 'ice');
        assert.equal(message.sessionId, session.sessionId);
        await remote.receive(message);
        assert.equal(peer.remoteCandidate.candidate, candidate.candidate);
    }
});

test('decoded FPS averages real frame counts over the recent stats intervals', () => {
    const makeAverager = runInNewContext(`
        ${readSection('function createDecodedFpsAverager()', 'const decodedFpsAverager')}
        createDecodedFpsAverager;
    `);
    const average = makeAverager();
    assert.equal(average.add(30, 2), null); // Wait for enough playback time.
    assert.equal(average.add(15, 1), 25); // 75 frames over 3 seconds.
    assert.equal(average.add(30, 1), 26.25);
    assert.equal(average.add(2, 1), 21.4); // A real slow interval remains visible.
    assert.equal(average.add(30, 1), 21.4); // Oldest second rolls out of the 5s window.
    average.reset(); // Reconnect or visibility boundary must drop old samples.
    assert.equal(average.add(30, 1), null);
    assert.equal(average.add(30, 2), 30);
});

function playbackPolicy(search = '') {
    return runInNewContext(`
        ${readSection('const DEFAULT_TCP_FALLBACK_RTT_MS', 'const TOKEN_CACHE_MARGIN_MS')}
        ${readSection('function clampTcpFallbackRtt(', '\n(() => {')}
        ${readSection('function requestedInitialHeight(', '// Picks the codec from local decode capability')}
        ${readSection('function selectedCandidatePairOf(', '// Early version:')}
        ({ withInitialHeight, logSelectedCandidatePair, retryStartupOverTcp });
    `, {
        URL, URLSearchParams,
        console: { log() {}, warn() {} }, playbackDebugLog() {},
        sdkConfig: () => ({}),
        firstFrameAt: null,
        pendingEdgeMediaStream: null,
        window: { location: { search } },
        navigator: {
            get connection() { assert.fail('Playback policy must use WebRTC stats'); },
        },
    });
}

const url = 'https://edge.example/app/main/whep?txSecret=abc';

test('startup preserves the edge default and supports explicit initial heights', () => {
    assert.equal(playbackPolicy().withInitialHeight(url), url);
    assert.equal(playbackPolicy('?initialHeight=0').withInitialHeight(url), url);
    const policy = playbackPolicy('?initialHeight=360');
    assert.equal(policy.withInitialHeight(url), url + '&initialHeight=360');
    const explicitWhepUrl = url + '&initialHeight=720';
    assert.equal(policy.withInitialHeight(explicitWhepUrl), explicitWhepUrl);
});

test('startup evidence comes from the selected ICE pair', async () => {
    const policy = playbackPolicy();
    const reports = [
        { type: 'candidate-pair', id: 'backup', state: 'succeeded', nominated: true,
            currentRoundTripTime: 0.8, availableIncomingBitrate: 10_000_000, remoteCandidateId: 'remote' },
        { type: 'candidate-pair', id: 'active', state: 'succeeded',
            currentRoundTripTime: 0.35, availableIncomingBitrate: 1_000_000, remoteCandidateId: 'remote' },
        { type: 'remote-candidate', id: 'remote', protocol: 'udp' },
        { type: 'transport', id: 'transport', selectedCandidatePairId: 'active' },
    ];
    const current = await policy.logSelectedCandidatePair({ getStats: async () => reports });
    assert.equal(current.rttMs, 350);
    assert.equal(current.incomingBps, 1_000_000);
    assert.equal(await policy.logSelectedCandidatePair({ getStats: async () => [reports[1]] }), null);
});

test('TCP retry needs both high UDP RTT and receive capacity on the current session', () => {
    const policy = playbackPolicy();
    const highRtt = { protocol: 'udp', rttMs: 350, incomingBps: 3_000_000 };
    const reader = {
        lastAnswerHasTcp: true,
        canSwitchTransport() { return true; },
        restartWithTcp() { this.tcpFallbackAttempted = true; return true; },
    };
    assert.equal(policy.retryStartupOverTcp(reader, { ...highRtt, incomingBps: undefined }), false);
    assert.equal(policy.retryStartupOverTcp(reader, { ...highRtt, incomingBps: 1_000_000 }), false);
    assert.equal(policy.retryStartupOverTcp(reader, { ...highRtt, rttMs: 100 }), false);
    assert.equal(policy.retryStartupOverTcp(reader, { ...highRtt, protocol: 'tcp' }), false);
    reader.lastAnswerHasTcp = false;
    assert.equal(policy.retryStartupOverTcp(reader, highRtt), false);
    reader.lastAnswerHasTcp = true;
    assert.equal(policy.retryStartupOverTcp(reader, highRtt), true);
    assert.equal(policy.retryStartupOverTcp(reader, highRtt), false);
});

function heavyLagFixture(connectionState = 'connected') {
    const calls = [];
    const pc = { connectionState };
    const audio = { kind: 'audio' };
    const picture = { kind: 'video' };
    class MediaStream {
        constructor(tracks) { this.tracks = tracks; }
        getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
        getVideoTracks() { return this.tracks.filter(track => track.kind === 'video'); }
    }
    const source = new MediaStream([audio, picture]);
    const video = { srcObject: source, play: async () => {} };
    const abrEngine = {
        currentTrackId: 2,
        videoTrackIds: [1, 2, 3],
        audioTrackId: 9,
        isAutoMode: true,
        notifyLayerSwitched(id) { this.currentTrackId = id; },
    };
    const controlClient = {
        ws: { readyState: 1 },
        selectLayer: id => calls.push(['video-layer', id]),
        setMediaState(state) {
            calls.push([state.video, state.audio]);
            return true;
        },
    };
    let now = 0;
    const policy = runInNewContext(`
        ${readSection('const HEAVY_LAG_MS', '// Playout buffer length')}
        ${readSection('function attachPlaybackMedia(', '// ── Viewer session tracking')}
        ({ checkVideoFreeze, syncHeavyLagAudio, leaveHeavyLagAudio });
    `, {
        video, MediaStream, abrEngine, controlClient,
        activePlaybackPath: { pc }, reader: null, WebSocket: { OPEN: 1 },
        Date: { now: () => now }, window: {}, document: { hidden: false }, clearTimeout,
        firstFrameDecoded: true, videoPaused: false, audioPaused: false, streamParked: false,
        currentMediaStream: source, lastVideoTrackId: null, pendingLayerRender: null,
        previousTrackType: 'video', ABR_REASON_AUTO_BANDWIDTH: 'auto_bandwidth',
        endPlaybackStall() {}, emitTelemetry() {}, stallWatchdog: { reset() {} },
        catchUpController: { reset() {} }, activePlaybackPathName: 'edge',
        captureAudioOnlyCover() {}, hideAudioOnlyCover() {}, restoreLayerRenderBuffer() {}, showToast() {},
    });
    return {
        ...policy, calls, source, video, pc, audio,
        stalledAt(ms) {
            now = ms;
            policy.checkVideoFreeze(true);
        },
    };
}

test('video freeze must exceed five seconds and then keeps the active connection audio', () => {
    const player = heavyLagFixture();
    player.stalledAt(0);
    player.stalledAt(5000);
    assert.equal(player.video.srcObject, player.source);
    player.stalledAt(5001);
    assert.deepEqual(player.video.srcObject.getAudioTracks(), [player.audio]);
    assert.equal(player.video.srcObject.getVideoTracks().length, 0);
    assert.deepEqual(player.calls, [['paused', 'resumed']]);
    player.leaveHeavyLagAudio();
    assert.equal(player.video.srcObject, player.source);
});

test('after a disconnect heavy lag waits for the connection and selects its lowest tier once', () => {
    const player = heavyLagFixture('disconnected');
    player.stalledAt(0);
    player.stalledAt(5001);
    assert.deepEqual(player.calls, []);
    player.pc.connectionState = 'connected';
    player.syncHeavyLagAudio();
    player.syncHeavyLagAudio();
    assert.deepEqual(player.calls, [['video-layer', 1], ['paused', 'resumed']]);
});

test('page visibility changes leave media playing and clear the video stall on hide', () => {
    const calls = [];
    let onVisibilityChange;
    const document = {
        hidden: false,
        addEventListener(event, callback) {
            assert.equal(event, 'visibilitychange');
            onVisibilityChange = callback;
        },
    };
    runInNewContext(readSection("document.addEventListener('visibilitychange'", 'function showToast('), {
        document, videoFreezeSince: 0, playbackVisibilityRevision: 0,
        abrEngine: { setPageHidden: hidden => calls.push(hidden ? 'ABR hidden' : 'ABR visible') },
        video: {
            srcObject: {},
            pause: () => assert.fail('Hiding the player must keep audio playing'),
            play: () => assert.fail('Showing the player must preserve the current playback state'),
        },
        lagTracker: { cancelStall: () => calls.push('stall cancelled') },
        clearHeavyLagTimer: () => calls.push('timer cleared'),
    });
    document.hidden = true;
    onVisibilityChange();
    document.hidden = false;
    onVisibilityChange();
    assert.deepEqual(calls, ['ABR hidden', 'stall cancelled', 'timer cleared', 'ABR visible']);
});
