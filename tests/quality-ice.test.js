import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');

function readSection(start, end) {
    const from = sdk.indexOf(start);
    const to = sdk.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `missing section ${start} .. ${end}`);
    return sdk.slice(from, to);
}

const heightConstant = sdk.match(/const ICE_TCP_MIN_HEIGHT = \d+;/)[0];
const lowLayerConstant = sdk.match(/const LOW_LAYER_TCP_RECONNECT_MS = [\d_]+;/)[0];

function transportPolicy(search = '') {
    return runInNewContext(`
        ${heightConstant}
        ${readSection('function requestedInitialHeight(', '// Picks the codec from local decode capability')}
        ({ iceTransportForQuality, resolveSessionIceTransport });
    `, {
        URL, URLSearchParams,
        console: { log() {}, warn() {} },
        window: { location: { search } },
    });
}

test('the requested layer height selects the ICE transport', () => {
    const policy = transportPolicy();
    assert.equal(policy.iceTransportForQuality('1440p'), 'tcp');
    assert.equal(policy.iceTransportForQuality('1080p'), 'tcp');
    assert.equal(policy.iceTransportForQuality('1080'), 'tcp');
    assert.equal(policy.iceTransportForQuality('720p'), 'tcp');
    assert.equal(policy.iceTransportForQuality('720'), 'tcp');
    assert.equal(policy.iceTransportForQuality('360p'), 'udp');
    assert.equal(policy.iceTransportForQuality('480p'), 'udp');
    for (const unknown of ['auto', 'abr', '-1', 'original', 'high', '7', '']) {
        assert.equal(policy.iceTransportForQuality(unknown), null, unknown);
    }
});

test('play resolves the transport from an explicit option, the pinned layer or initialHeight', () => {
    assert.equal(transportPolicy().resolveSessionIceTransport({ quality: '720p' }), 'tcp');
    assert.equal(transportPolicy().resolveSessionIceTransport({ quality: '480p' }), 'udp');
    assert.equal(transportPolicy().resolveSessionIceTransport({ iceTransport: 'udp', quality: '1080p' }), 'udp');
    assert.equal(transportPolicy().resolveSessionIceTransport({ iceTransport: 'tcp', quality: '360p' }), 'tcp');
    assert.equal(transportPolicy().resolveSessionIceTransport({}), null);
    assert.equal(transportPolicy().resolveSessionIceTransport({ quality: 'auto' }), null);

    assert.equal(transportPolicy('?initialHeight=1080').resolveSessionIceTransport({}), 'tcp');
    assert.equal(transportPolicy('?initialHeight=720').resolveSessionIceTransport({}), 'tcp');
    assert.equal(transportPolicy('?initialHeight=360').resolveSessionIceTransport({}), 'udp');

    // A WHEP URL's own initialHeight is honoured before the page query.
    const whep = 'https://edge.example/app/main/whep?initialHeight=1080';
    assert.equal(transportPolicy().resolveSessionIceTransport({}, whep), 'tcp');
});

test('a requested transport skips the startup UDP/TCP race', () => {
    const source = readSection('function negotiateAndConnect(', '// mmx only accepts the ABR control WebSocket');
    assert.match(source, /const requestedTransport = platform \? sessionIceTransport : null;/);
    assert.match(source, /platform && !rememberedTransport && !requestedTransport \? createEdgeTransportRace\(url, generation\) : null/);
    assert.match(source, /createReader\(race \? 'udp' : requestedTransport \|\| rememberedTransport \|\| undefined\)/);
    assert.match(source, /if \(race\) createReader\('tcp'\);/);
});

function highLayerPolicy() {
    let now = 0;
    let attempts = 0;
    const abrEngine = {
        isAutoMode: true,
        currentTrackId: 7,
        audioTrackId: 1,
        videoTrackIds: [3, 7],
        layerSettledAt: 0,
        trackRegistry: {
            3: { id: 3, type: 'video', width: 640, height: 360 },
            7: { id: 7, type: 'video', width: 1280, height: 720 },
        },
    };
    const reader = {
        forceTcp: false,
        lastAnswerHasTcp: true,
        conf: {},
        canSwitchTransport: () => true,
        restartWithTcp() { attempts++; this.forceTcp = true; return true; },
    };
    const sandbox = {
        abrEngine,
        reader,
        lowLayerUdpObservation: null,
        highLayerUdpObservation: null,
        sessionIceTransport: null,
        playbackVisibilityRevision: 0,
        ICE_TCP_MIN_HEIGHT: Number(/\d+/.exec(heightConstant)[0]),
        performance: { now: () => now },
        console: { warn() {} },
    };
    const context = runInNewContext(`
        ${lowLayerConstant}
        ${readSection('function iceTransportForLayerHeight(', '// An explicit iceTransport wins')}
        ${readSection('function selectedCandidatePairOf(', 'function retryStartupOverTcp(')}
        ({ maybeSwitchHighLayerToTcp, applyQualityIceTransport, selectedCandidatePairOf });
    `, sandbox);

    let pc = {};
    return {
        abrEngine,
        get attempts() { return attempts; },
        get sessionTransport() { return sandbox.sessionIceTransport; },
        replacePeer() { pc = {}; },
        sample(at, { protocol = 'udp', eligible = true } = {}) {
            now = at;
            const stats = [
                { id: 'transport', type: 'transport', selectedCandidatePairId: 'selected' },
                { id: 'selected', type: 'candidate-pair', state: 'succeeded', remoteCandidateId: 'active-remote' },
                { id: 'active-remote', protocol },
            ];
            const { pair, byId } = context.selectedCandidatePairOf(stats);
            return context.maybeSwitchHighLayerToTcp(pc, pair, byId, eligible);
        },
        pick(trackId) {
            context.applyQualityIceTransport(trackId);
        },
    };
}

test('a settled 720p layer on UDP renegotiates over TCP once', () => {
    const policy = highLayerPolicy();
    assert.equal(policy.sample(0), false);
    assert.equal(policy.sample(9_999), false);
    assert.equal(policy.sample(10_000), true);
    assert.equal(policy.attempts, 1);
    policy.replacePeer();
    assert.equal(policy.sample(50_000), false);
    assert.equal(policy.sample(80_000), false);
    assert.equal(policy.attempts, 1);
});

test('lower layers, TCP sessions and interrupted samples keep the current transport', () => {
    for (const setup of [
        policy => { policy.abrEngine.currentTrackId = 3; },
        policy => { policy.abrEngine.layerSettledAt = 50_000; },
        policy => policy.replacePeer(),
        policy => policy.sample(50_000, { protocol: 'tcp' }),
        policy => policy.sample(50_000, { eligible: false }),
    ]) {
        const policy = highLayerPolicy();
        policy.sample(0);
        setup(policy);
        assert.equal(policy.sample(50_000), false);
        assert.equal(policy.attempts, 0);
    }
});

test('a manual 720p pick moves this session to TCP while a 360p pick waits for UDP', () => {
    const pinned = highLayerPolicy();
    pinned.pick(7);
    assert.equal(pinned.sessionTransport, 'tcp');
    assert.equal(pinned.attempts, 1);

    const lower = highLayerPolicy();
    lower.pick(3);
    assert.equal(lower.sessionTransport, 'udp');
    assert.equal(lower.attempts, 0);

    const alreadyTcp = highLayerPolicy();
    alreadyTcp.pick(7);
    alreadyTcp.pick(7);
    assert.equal(alreadyTcp.attempts, 1);
});
