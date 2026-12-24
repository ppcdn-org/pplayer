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

function transportPolicy(search = '', storage = new Map()) {
    return runInNewContext(`
        ${heightConstant}
        ${readSection('function requestedInitialHeight(', '// Picks the codec from local decode capability')}
        ({ iceTransportForQuality, resolveSessionIceTransport, qualityHeight, withInitialHeight, withPlatformStartupHeight });
    `, {
        URL, URLSearchParams,
        console: { log() {}, warn() {} },
        window: { location: { search } },
        localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    });
}

test('the requested layer height selects the ICE transport', () => {
    const policy = transportPolicy();
    for (const quality of ['1440p', '1080p', '1080', '720p', '720', '360p', '480p']) {
        assert.equal(policy.iceTransportForQuality(quality), null, quality);
    }
    for (const unknown of ['auto', 'abr', '-1', 'original', 'high', '7', '']) {
        assert.equal(policy.iceTransportForQuality(unknown), null, unknown);
    }
});

test('play binds ICE to the pinned layer or initialHeight, ignoring conflicting overrides', () => {
    assert.equal(transportPolicy().resolveSessionIceTransport({ quality: '720p' }), null);
    assert.equal(transportPolicy().resolveSessionIceTransport({ quality: '480p' }), null);
    assert.equal(transportPolicy().resolveSessionIceTransport({ iceTransport: 'udp', quality: '1080p' }), null);
    assert.equal(transportPolicy().resolveSessionIceTransport({ iceTransport: 'tcp', quality: '360p' }), null);
    assert.equal(transportPolicy().resolveSessionIceTransport({}), null);
    assert.equal(transportPolicy().resolveSessionIceTransport({ quality: 'auto' }), null);

    assert.equal(transportPolicy('?initialHeight=1080').resolveSessionIceTransport({}), null);
    assert.equal(transportPolicy('?initialHeight=720').resolveSessionIceTransport({}), null);
    assert.equal(transportPolicy('?initialHeight=360').resolveSessionIceTransport({}), null);

    // A WHEP URL's own initialHeight is honoured before the page query.
    const whep = 'https://edge.example/app/main/whep?initialHeight=1080';
    assert.equal(transportPolicy().resolveSessionIceTransport({}, whep), null);
    const policy = transportPolicy();
    const lower = policy.withInitialHeight(whep, policy.qualityHeight('360p'));
    assert.equal(new URL(lower).searchParams.get('initialHeight'), '360');
    assert.equal(policy.resolveSessionIceTransport({ quality: '360p' }, lower), null);
});

test('a requested transport skips the startup UDP/TCP race', () => {
    const source = readSection('function negotiateAndConnect(', '// mmx only accepts the ABR control WebSocket');
    assert.match(source, /const requestedTransport = platform \? resolveSessionIceTransport\(sdkLastPlayOptions, url\) : null;/);
    assert.match(source, /const race = platform && icePath === 'auto' \? createEdgeTransportRace\(url, generation\) : null/);
    assert.match(source, /reader = createReader\('udp'\)/);
    assert.match(source, /createReader\('tcp'\)/);
});

function switchPolicy() {
    const attempts = [];
    const abrEngine = {
        isAutoMode: true,
        currentTrackId: 7,
        audioTrackId: 1,
        videoTrackIds: [3, 7],
        layerSettledAt: 0,
        trackRegistry: {
            1: { id: 1, type: 'audio' },
            3: { id: 3, type: 'video', width: 640, height: 360 },
            7: { id: 7, type: 'video', width: 1280, height: 720 },
            8: { id: 8, type: 'video', width: 1080, height: 1920 },
        },
    };
    const reader = {
        conf: { platform: true },
        pc: { connectionState: 'connected' },
        restartWithTransport(transport, height) {
            this.layerIcePreference = transport;
            attempts.push([transport, height]);
            return true;
        },
    };
    const sandbox = {
        abrEngine,
        reader,
        activePlaybackPath: reader,
        ICE_TCP_MIN_HEIGHT: Number(/\d+/.exec(heightConstant)[0]),
        console: { warn() {} },
    };
    const context = runInNewContext(`
        ${readSection('function iceTransportForLayerHeight(', 'function iceTransportForQuality(')}
        ${readSection('function trackShortSide(', 'function retryStartupOverTcp(')}
        applyQualityIceTransport;
    `, sandbox);

    return { pick: context, attempts, reader };
}

test('crossing the 720p boundary does not renegotiate ICE', () => {
    const { pick, attempts } = switchPolicy();
    assert.equal(pick(7), false);
    assert.equal(pick(8), false);
    assert.equal(pick(3), false);
    assert.equal(pick(7), false);
    assert.deepEqual(attempts, []);
});

test('startup race only chooses TCP when its RTT is below 20 percent of UDP', () => {
    const source = readSection('function createEdgeTransportRace(', 'function observeTelemetryIce(');
    assert.match(source, /tcp\.rtt < udp\.rtt \* 0\.2/);
    assert.doesNotMatch(source, /udp\.rtt - tcp\.rtt >= 100/);
});

test('TURN/TLS fallback uses relay-only ICE and filters non-TURN servers', () => {
    const source = readSection('canUseTurnTLS()', 'restartWithTransport(transport, height = 0)');
    assert.match(source, /isReaderTurnTls443Url/);
    const setup = readSection('  #setupPeerConnection(iceServers, generation', '  #preferVideoCodec');
    assert.match(setup, /iceTransportPolicy: this\.forceRelay \? 'relay' : 'all'/);
    assert.match(setup, /TURN\/TLS ICE server is unavailable/);
});

test('startup race immediately chooses UDP when its measured RTT is below 100ms', () => {
    const source = readSection('function createEdgeTransportRace(', 'function observeTelemetryIce(');
    assert.match(source, /udp\.rtt < FAST_UDP_RTT_MS/);
    assert.match(source, /chosen = 'udp'/);
});

test('startup race allows TURN/TLS TCP enough time before UDP fallback', () => {
    const source = readSection('function createEdgeTransportRace(', 'function observeTelemetryIce(');
    assert.match(source, /\}, 10000\);/);
});

test('TURN relay-only does not force remote candidates to TCP-only', () => {
    const source = readSection('  #setAnswer(answer) {', '  canSwitchTransport()');
    assert.match(source, /this\.forceTcp && !this\.forceRelay/);
    assert.match(source, /this\.forceRelay\) \{[\s\S]*?sdp = original;/);
});

test('ICE path selector defaults to Auto with the required options', () => {
    assert.match(sdk, /id: 'icePathSelect'/);
    assert.match(sdk, /\['auto', 'Auto'\]/);
    assert.match(sdk, /\['turn-tls', 'TURN\/TLS:443'\]/);
    assert.match(sdk, /\['tcp', 'TCP:8189'\]/);
    assert.match(sdk, /\['udp', 'UDP:8890'\]/);
    assert.match(sdk, /icePathSelect\.value = 'auto'/);
});

test('ICE path preference forces TURN, TCP, or UDP reader selection', () => {
    const source = readSection('function negotiateAndConnect(', '// mmx only accepts the ABR control WebSocket');
    assert.match(source, /icePath === 'turn-tls'/);
    assert.match(source, /icePath === 'tcp'/);
    assert.match(source, /icePath === 'udp'/);
    assert.match(source, /icePath === 'auto' \? createEdgeTransportRace/);
});

test('ICE connection label distinguishes TURN/TLS from UDP', () => {
    const helper = sdk.slice(sdk.indexOf('function candidatePairPathLabel('), sdk.indexOf('function isTurnTls443Url('));
    assert.match(helper, /relayProtocol === 'tls'\) return 'TURN\/TLS'/);
    assert.match(helper, /relayProtocol === 'tcp'\) return 'TURN\/TCP'/);
    assert.match(helper, /protocol === 'udp'\) return 'UDP'/);
    assert.match(sdk, /'ICE-connection': iceConnectionLabel/);
});

test('startup race recognizes TURN relay pairs as the TCP leg', () => {
    const source = readSection('function createEdgeTransportRace(', 'function observeTelemetryIce(');
    assert.match(source, /matchesTransport/);
    assert.match(source, /sample\?\.localType === 'relay'/);
    assert.match(source, /relayProtocol === 'tls'/);
    assert.match(source, /udp\.ready && tcp\.failed/);
});

test('startup race promotes the fallback transport when the timer expires', () => {
    const source = readSection('function createEdgeTransportRace(', 'function observeTelemetryIce(');
    assert.match(source, /legs\[transport\]\.promote\(\)/);
});

test('platform WHEP discovers ICE servers from OPTIONS instead of fixed STUN only', () => {
    const source = readSection('  #requestICEServers() {', '  #setupPeerConnection(iceServers, generation');
    assert.match(source, /method: 'OPTIONS'/);
    assert.match(source, /#linkToIceServers/);
    assert.match(source, /platform-fallback/);
});

test('selected ICE diagnostics include IPv6 and relay details', () => {
    const source = sdk.slice(sdk.indexOf('function candidatePairDetails('), sdk.indexOf('function createEdgeTransportRace('));
    assert.match(source, /ipv6:/);
    assert.match(source, /relayProtocol/);
});

test('platform Auto defaults to 1080p without capping manual quality', () => {
    const url = 'https://edge.example/app/main/whep?txTime=1';
    const storage = new Map([['pplayer.abrHeight.v1:/app/main/whep', '720']]);
    const policy = transportPolicy('', storage);
    const height = (p, target = url, quality = 'auto') => {
        const startup = p.withPlatformStartupHeight(target, quality);
        assert.equal(new URL(startup).searchParams.get('txTime'), '1');
        return Number(new URL(startup).searchParams.get('initialHeight'));
    };
    assert.equal(height(policy), 1080);
    assert.equal(height(transportPolicy('?initialHeight=1440')), 1080);
    assert.equal(height(transportPolicy('?initialHeight=1440'), `${url}&initialHeight=360`), 720);
    assert.equal(height(policy, url, '360p'), 360);
    assert.equal(height(policy, url, '1440p'), 1440);
});

test('a layer within the current transport band does not renegotiate', () => {
    const { pick, attempts, reader } = switchPolicy();
    reader.layerIcePreference = 'tcp';
    assert.equal(pick(7), false);
    assert.equal(pick(8), false);
    assert.deepEqual(attempts, []);
});

test('transport trials and unconnected peers are left alone', () => {
    const { pick, attempts, reader } = switchPolicy();
    reader.conf.transportTrial = 'udp';
    assert.equal(pick(7), false);
    reader.conf.transportTrial = null;
    reader.pc.connectionState = 'connecting';
    assert.equal(pick(7), false);
    assert.deepEqual(attempts, []);
});


test('audio-only quality changes do not renegotiate ICE', () => {
    const { pick, attempts } = switchPolicy();
    assert.equal(pick(7), false);
    assert.equal(pick(1), false);
    assert.equal(pick(3), false);
    assert.deepEqual(attempts, []);
});

test('transport renegotiation reuses the ABR session instead of resetting warmup', () => {
    const source = readSection('function initControlClient(', '// ✅ NEW: Handle video resume');
    assert.match(source, /const reuseControl = /);
    assert.match(source, /if \(!reuseControl\) \{[\s\S]*?abrEngine\.beginSession\(\)/);
    assert.match(source, /if \(reuseControl\) \{[\s\S]*?controlClient\.rebind\(/);
});

test('an Edge switch to 360p keeps ICE fixed without a client downgrade request', () => {
    const { pick, attempts, reader } = switchPolicy();
    reader.layerIcePreference = 'tcp';
    const abrEngine = {
        currentTrackId: 7,
        trackRegistry: { 3: { type: 'video', width: 640, height: 360 } },
        notifyLayerSwitched(id) { this.currentTrackId = id; },
        upgradeTrial: null, upgradeBackoffUntil: 0, upgradeBackoffMs: 90000,
    };
    const onSwitch = runInNewContext(`
        let previousTrackType = 'video';
        const callbacks = {
            ${readSection('onLayerSwitched: (id) => {', '// Pause video on audio-only to save bandwidth')}
            },
        };
        callbacks.onLayerSwitched;
    `, {
        console: { log() {} }, abrEngine, reader, heavyLagAudio: null, videoPaused: false,
        applyQualityIceTransport: pick, completeAbrTelemetry() {}, ABR_REASON_AUTO_BANDWIDTH: 'auto_bandwidth',
    });
    onSwitch(3);
    assert.deepEqual(attempts, []);
    assert.equal(reader.pendingLayerAfterTransportSwitch, undefined);
    onSwitch(3);
    assert.equal(attempts.length, 0);
});
