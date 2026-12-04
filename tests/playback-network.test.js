import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');

function readSection(start, end) {
    const from = sdk.indexOf(start);
    const to = sdk.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return sdk.slice(from, to);
}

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
        ${readSection('const DEFAULT_TCP_FALLBACK_RTT_MS', 'const P2P_UNAVAILABLE_TTL_MS')}
        ${readSection('function clampTcpFallbackRtt(', '\n(() => {')}
        ${readSection('function requestedInitialHeight(', '// Picks the codec from local decode capability')}
        ${readSection('function selectedCandidatePairOf(', '// Early version:')}
        ({ withInitialHeight, logSelectedCandidatePair, retryStartupOverTcp });
    `, {
        URL, URLSearchParams,
        console: { log() {}, warn() {} },
        sdkConfig: () => ({}),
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
        performance: { now: () => now }, document: { hidden: false }, clearTimeout,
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
