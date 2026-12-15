import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');
function section(start, end) {
    return sdk.slice(sdk.indexOf(start), sdk.indexOf(end, sdk.indexOf(start)));
}

test('H.264 fixed VUI timing preserves integer and fractional nominal FPS', () => {
    const parse = runInNewContext(
        section('function unescapeRBSP(', '// Finds Annex-B') +
        section('function parseH264NominalFps(', 'function attachSeiTimestampReader(') +
        '\nparseH264NominalFps'
    );
    const sps = (hex) => Buffer.from(hex, 'hex');
    // High profile SPS emitted by libx264 with force-cfr enabled.
    assert.equal(parse(sps('6764000aacd94426c044000003000400000300f23c489658')), 30);
    assert.equal(parse(sps('6764000aacd94426c04400000fa40003a9823c489658')), 30000 / 1001);
    assert.equal(parse(sps('6764000aacd94426c044000003000400000300f03c489658')), null);
});

test('decoded FPS is weighted by the duration of adjacent RTP samples', () => {
    const avg = runInNewContext(
        section('function createDecodedFpsAverager(', 'const decodedFpsAverager =') +
        '\ncreateDecodedFpsAverager()'
    );
    assert.equal(avg.add(20, 1), null);
    assert.equal(avg.add(35, 2), 30);
    assert.equal(avg.add(30, 2), 30);
    assert.equal(avg.sampleSeconds, 5);
    avg.reset();
    assert.equal(avg.sampleSeconds, 0);
});

test('decode diagnostics use interval counter deltas and mark unavailable metrics', () => {
    const describe = runInNewContext(
        section('function decodeDiagnosticDetails(', 'async function updateStats(') +
        '\n' + 'decodeDiagnosticDetails'
    );
    const previous = { framesDropped: 10, jitterBufferEmittedCount: 30, jitterBufferDelay: 1.5, totalDecodeTime: 0.2 };
    const report = { framesDropped: 14, jitterBufferEmittedCount: 50, jitterBufferDelay: 2.5,
        totalDecodeTime: 0.26, decoderImplementation: 'test-decoder', powerEfficientDecoder: false };
    assert.equal(describe(report, previous, 10),
        ' dropped=4 jitterOut=20 jitterDelayMs=50.0 jitterTargetMs=- jitterMinMs=- decodeMsPerFrame=6.0 decoder=test-decoder powerEfficient=false');
    assert.match(describe(report, null, 0), /dropped=- jitterOut=- jitterDelayMs=- jitterTargetMs=- jitterMinMs=- decodeMsPerFrame=-/);
});

test('Connection stats show the selected ICE pair protocol, not another succeeded pair', () => {
    const render = runInNewContext(`
        ${section('function selectedCandidatePairOf(', '// Report startup evidence')}
        ${section('function renderStatGroup(', 'let videoPaused')}
        (stats) => {
            const { pair, byId } = selectedCandidatePairOf(stats);
            ${section('const iceProtocol = pair?.state', '// --- Compute live metrics ---')}
            const activePlaybackPathName = 'edge';
            const activeEdgeNodeName = 'test';
            ${section("let html = renderStatGroup('Connection'", 'const displayW =')}
            return html;
        };
    `);
    const records = [
        { id: 'transport', type: 'transport', selectedCandidatePairId: 'tcp-pair' },
        { id: 'tcp-pair', type: 'candidate-pair', state: 'succeeded', remoteCandidateId: 'tcp-candidate' },
        { id: 'udp-pair', type: 'candidate-pair', state: 'succeeded', remoteCandidateId: 'udp-candidate' },
        { id: 'tcp-candidate', protocol: 'tcp' },
        { id: 'udp-candidate', protocol: 'udp' },
    ];
    assert.match(render(records), /ICE-connection:<\/span><span class="stat-val">TCP/);
    records[0].selectedCandidatePairId = 'udp-pair';
    assert.match(render(records), /ICE-connection:<\/span><span class="stat-val">UDP/);
    records[2].state = 'in-progress';
    assert.match(render(records), /ICE-connection:<\/span><span class="stat-val">N\/A/);
});

function fixture({ sendBeacon, stalledFor = 820 } = {}) {
    const requests = [];
    const tokens = [];
    const playbackLag = [];
    const timers = new Map();
    let now = 100_000;
    let nextId = 0;
    const config = { telemetryUrl: 'https://stat.example/v1/telemetry/events' };
    class Clock extends Date {
        constructor(value = now) { super(value); }
        static now() { return now; }
    }
    const vm = runInNewContext(`
        let playStartedAt = Date.now();
        let activePlaybackPathName = 'edge';
        let videoFreezeSince = null;
        const countRow = {};
        const statsContainer = { querySelector: () => countRow };
        const DEFAULT_LAG_THRESHOLD_MS = 2000;
        ${section('const TELEMETRY_BATCH_SIZE', 'function postPlaySession(')}
        ${section('function reportFirstPresentedFrame(', '// Marks firstFrameAt')}
        ${section('function candidatePairProtocol(', '// Report startup evidence')}
        ${section('function observeTelemetryIce(', 'function shouldTryTcp(')}
        ${section('function incrementPlaybackStallCount(', "video.addEventListener('playing'")}
        ({
            begin(config, id) { telemetrySession = openTelemetrySession(config, id); },
            end(beacon = false) { flushTelemetry({ all: true, beacon }); telemetrySession = null; },
            path(value) { activePlaybackPathName = value; },
            emitTelemetry, reportFirstPresentedFrame, observeTelemetryIce, endPlaybackStall, countRow,
        });
    `, {
        Date: Clock, TextEncoder, Blob, AbortController,
        window: { pplayer: { onPlaybackLag: (_url, duration) => playbackLag.push(duration) } },
        reader: null,
        navigator: { sendBeacon },
        fetch(url, options) {
            return new Promise(resolve => requests.push({ url, ...options, resolve }));
        },
        setTimeout(callback, delay = 0) {
            const id = ++nextId;
            timers.set(id, { callback, at: now + delay });
            return id;
        },
        clearTimeout: id => timers.delete(id),
        newClientId: () => `id-${++nextId}`,
        sdkConfig: () => config,
        mintViewerToken(...args) {
            tokens.push(args);
            return Promise.resolve({ txTime: 'fresh-time', txSecret: 'fresh-token' });
        },
        lagTracker: {
            stalledSince: now - stalledFor,
            playbackStallCount: 0,
            endStall() { this.stalledSince = null; return false; },
        },
    });
    return {
        ...vm, config, requests, tokens, playbackLag,
        async respond(request, status, retryAfter = null) {
            request.resolve({ status, headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}) });
            await new Promise(setImmediate);
        },
        advance(ms) {
            const until = now + ms;
            for (;;) {
                const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
                if (!next || next[1].at > until) break;
                now = next[1].at;
                timers.delete(next[0]);
                next[1].callback();
            }
            now = until;
        },
    };
}

function start(player, id) {
    player.begin({
        ppcenter: 'https://center.example',
        appId: 'demo', streamName: `stream-${id}`, txTime: 'abc', txSecret: `token-${id}`,
    }, id);
    player.emitTelemetry('session_start', { path: 'edge' });
}

test('retry after 429 or 503 keeps the full batch and its original attribution', async () => {
    const player = fixture();
    start(player, 'a');
    player.emitTelemetry('session_stop');
    player.end();
    const original = player.requests[0];
    await player.respond(original, 429, '3');
    player.config.telemetryUrl = 'https://stat2.example/v1/telemetry/events';
    start(player, 'b');
    player.emitTelemetry('session_stop');
    player.end();
    const second = player.requests[1];
    assert.equal(JSON.parse(second.body).sessionId, 'b');
    assert.equal(second.url, player.config.telemetryUrl);
    await player.respond(second, 202);
    player.advance(2999);
    assert.equal(player.requests.length, 2);
    player.advance(1);
    assert.equal(player.requests[2].url, original.url);
    assert.equal(player.requests[2].body, original.body);
    await player.respond(player.requests[2], 503);
    player.advance(1999);
    assert.equal(player.requests.length, 3);
    player.advance(1);
    assert.equal(player.requests[3].body, original.body);
    await player.respond(player.requests[3], 202);
});

test('400 is terminal and 401 refreshes the viewer token for future events', async () => {
    const player = fixture();
    start(player, 'a');
    player.advance(5000);
    const first = player.requests[0];
    await player.respond(first, 401);
    assert.equal(player.tokens.length, 1);
    assert.equal(player.tokens[0][3].force, true);
    player.emitTelemetry('ice_transport', { protocol: 'udp' });
    player.advance(5000);
    const second = JSON.parse(player.requests[1].body);
    assert.equal(second.sessionId, 'a');
    assert.equal(second.txSecret, 'fresh-token');
    assert.deepEqual(second.events.map(event => event.eventType), ['ice_transport']);
    await player.respond(player.requests[1], 400);
    player.advance(60_000);
    assert.equal(player.requests.length, 2);
});

test('unload splits large UTF-8 batches and falls back to keepalive when beacon declines', async () => {
    const attempted = [];
    const player = fixture({
        sendBeacon(url, body) {
            attempted.push({ url, body });
            return false;
        },
    });
    start(player, 'a');
    for (let i = 0; i < 30; i++) {
        player.emitTelemetry('abr_switch', { details: '文'.repeat(5000) });
    }
    player.end(true);

    assert.ok(attempted.length > 1);
    const ids = new Set();
    for (const { body } of attempted) {
        assert.equal(body.type, 'text/plain');
        assert.ok(body.size < 64 * 1024);
        const { sessionId, events } = JSON.parse(await body.text());
        assert.equal(sessionId, 'a');
        assert.ok(events.length <= 20);
        for (const event of events) ids.add(event.eventId);
    }
    assert.equal(ids.size, 31);
    assert.equal(player.requests.length, attempted.length);
    assert.ok(player.requests.every(request => request.keepalive));
});

test('QoE events carry the presentation, per-stall duration and selected ICE path', () => {
    const player = fixture();
    start(player, 'a');
    player.path('p2p');
    player.reportFirstPresentedFrame('p2p');
    player.reportFirstPresentedFrame('p2p');
    player.endPlaybackStall();
    const pc = {};
    const byId = new Map([['candidate', { protocol: 'udp' }]]);
    const pair = { id: 'selected', state: 'succeeded', remoteCandidateId: 'candidate', currentRoundTripTime: 0.371 };
    player.observeTelemetryIce(pc, pair, byId);
    player.observeTelemetryIce(pc, pair, byId);
    player.end();
    const { events } = JSON.parse(player.requests[0].body);
    assert.deepEqual(events.map(event => event.eventType), ['session_start', 'first_frame', 'rebuffer', 'ice_transport']);
    assert.ok(events.slice(1).every(event => event.path === 'p2p'));
    assert.deepEqual(events[2].properties, { count: 1, durationMs: 820, path: 'p2p' });
    assert.equal(events[3].properties.rttMs, 371);
});

test('the playback lag callback fires once at the inclusive 2000 ms threshold', () => {
    const short = fixture({ stalledFor: 1999 });
    short.endPlaybackStall();
    assert.deepEqual(short.playbackLag, []);
    assert.equal(short.countRow.textContent, undefined);

    const qualifying = fixture({ stalledFor: 2000 });
    qualifying.endPlaybackStall();
    qualifying.endPlaybackStall();
    assert.deepEqual(qualifying.playbackLag, [2000]);
    assert.equal(qualifying.countRow.textContent, 1);
});

test('ABR emits the applied layer once and covers audio-only and video recovery', () => {
    const events = [];
    const abrEngine = {
        currentTrackId: 3, audioTrackId: 9, videoTrackIds: [1, 2, 3], maxLayerHeight: 720,
        trackShortSide: id => ({ 1: 360, 2: 720, 3: 1080 })[id],
        highestAllowedLayer: () => 2,
        notifyLayerSwitched(id) { this.currentTrackId = id; },
    };
    const selected = [];
    const player = runInNewContext(`
        ${section('let pendingAbrTelemetry', 'function trackClientFpsForReport(')}
        ({ switchMediaTrack, completeAbrTelemetry });
    `, {
        abrEngine, previousTrackType: 'video', videoPaused: false,
        lastVideoTrackId: 3, playSessionId: 'session', pendingLayerRender: null,
        ABR_REASON_AUTO_BANDWIDTH: 'auto_bandwidth',
        activePlaybackPathName: 'edge', applyQualityIceTransport: () => false,
        controlClient: { selectLayer: id => selected.push(id), setMediaState() {} },
        captureAudioOnlyCover() {}, hideAudioOnlyCover() {}, restoreLayerRenderBuffer() {},
        leaveHeavyLagAudio() {}, resumeVideoFromAudioOnly() {},
        emitTelemetry(type, properties) { events.push({ type, ...properties }); },
    });
    player.switchMediaTrack(9, 'auto_bandwidth', { decision: 'downgrade', reason: 'congestion' });
    player.switchMediaTrack(3, 'auto_bandwidth', { decision: 'upgrade', reason: 'recovery' });
    assert.deepEqual(selected, [2]);
    assert.deepEqual(events.map(event => event.type), ['abr_switch', 'audio_only']);
    player.completeAbrTelemetry(2);
    player.completeAbrTelemetry(2);
    assert.deepEqual(events.at(-1), { type: 'abr_switch', from: 9, to: 2, decision: 'upgrade', reason: 'recovery' });
    assert.equal(events.length, 3);
});
