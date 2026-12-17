import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');
const stunCode = sdk.match(/^const PLATFORM_STUN_URL = .*;$/m)[0];
const debugCode = sdk.slice(sdk.indexOf('const playbackDebug'), sdk.indexOf('function __require'));
const timingCode = sdk.slice(sdk.indexOf('function startupBegin()'), sdk.indexOf('function tokenCacheKey('));
const readerCode = sdk.slice(sdk.indexOf('const STREAM_GONE_MAX_404'), sdk.indexOf('exports["MMXControlClient"]'));

test('startup timing isolates overlapping plays and measures from a zero clock', () => {
    let now = 0;
    const logs = [];
    const timing = runInNewContext(`
        let startupSequence = 0;
        let startupTrace = null;
        ${debugCode}
        ${timingCode}
        ({ startupBegin, startupMark });
    `, { URLSearchParams, location: { search: '?debug=verbose' }, performance: { now: () => now }, console: { log: text => logs.push(text) } });
    const first = timing.startupBegin();
    timing.startupMark('post-start', '', first);
    now = 25;
    timing.startupMark('answer-received', '', first, 'post-start');
    assert.match(logs.at(-1), /run=1 duration=25ms since=post-start/);
    const second = timing.startupBegin();
    timing.startupMark('token', 'stale', first);
    assert.equal(logs.length, 2);
    timing.startupMark('media-attached', '', second);
    now = 40;
    timing.startupMark('first-frame', '', second, 'media-attached');
    assert.match(logs.at(-2), /run=2 duration=15ms since=media-attached/);
    assert.match(logs.at(-1), /total 15ms/);
    timing.startupMark('late-stage', '', second);
    assert.equal(logs.length, 5);
});

function mediaTimingFixture(search = '?debug=verbose') {
    let now = 0;
    let nextTimer = 1;
    const timers = new Map();
    const logs = [];
    const timing = runInNewContext(`
        let startupSequence = 0;
        let startupTrace = null;
        ${debugCode}
        ${timingCode}
        ({ startupBegin, startupMark, recordStartupVideoFrame,
            recordStartupPresentation, startStartupMediaStats });
    `, {
        URLSearchParams, location: { search }, performance: { now: () => now },
        console: { log: text => logs.push(text) },
        setTimeout(callback, delay) {
            const id = nextTimer++;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout: id => timers.delete(id),
    });
    return {
        ...timing, logs, timers,
        setTime(value) { now = value; },
        fireTimer() {
            const [id, timer] = timers.entries().next().value;
            timers.delete(id);
            timer.callback();
        },
    };
}

test('presentation timing matches the presented RTP frame instead of an earlier keyframe', () => {
    const timing = mediaTimingFixture();
    const trace = timing.startupBegin();
    timing.setTime(10);
    timing.recordStartupVideoFrame({ timestamp: 111, type: 'key' }, 'peer1.', trace);
    timing.setTime(20);
    timing.recordStartupVideoFrame({
        timestamp: 99999, type: 'delta', getMetadata: () => ({ rtpTimestamp: 222 }),
    }, 'peer1.', trace);
    timing.setTime(40);
    timing.recordStartupPresentation(40, {
        rtpTimestamp: 222, receiveTime: 15, presentationTime: 35,
        expectedDisplayTime: 50, processingDuration: 0.003,
    }, trace);
    assert.equal(trace.marks.get('presented-frame-encoded'), 20);
    assert.equal(trace.marks.get('presented-frame-received'), 15);
    assert.equal(trace.marks.get('presented-frame-composited'), 35);
    const detail = timing.logs.at(-1);
    assert.match(detail, /matched-encoded-frame=true/);
    assert.match(detail, /decoder-processing=3.0ms/);
    assert.match(detail, /receive-to-compositor=20.0ms/);
    assert.match(detail, /callback-after-compositor=5.0ms/);
    assert.match(detail, /compositor-to-expected-display=15.0ms/);
});

test('missing native frame metadata stays unavailable and the frame history is bounded', () => {
    const timing = mediaTimingFixture();
    const trace = timing.startupBegin();
    for (let timestamp = 0; timestamp < 130; timestamp++) {
        timing.recordStartupVideoFrame({ timestamp, type: 'delta' }, 'peer1.', trace);
    }
    assert.equal(trace.videoFrames.size, 120);
    timing.recordStartupPresentation(0, {}, trace);
    assert.match(timing.logs.at(-1), /matched-encoded-frame=false/);
    assert.doesNotMatch(timing.logs.at(-1), /decoder-processing|receive-to-compositor/);
    assert.equal(trace.marks.has('presented-frame-composited'), false);
});

test('startup stats sampling stops after decode, first presentation or its time budget', async () => {
    const timing = mediaTimingFixture();
    const trace = timing.startupBegin();
    const report = { type: 'inbound-rtp', kind: 'video', packetsReceived: 1, framesDecoded: 0 };
    const pc = { connectionState: 'connected', getStats: async () => new Map([['video', report]]) };
    timing.startStartupMediaStats(pc, trace);
    await new Promise(setImmediate);
    assert.equal(timing.timers.size, 1);
    assert.equal([...timing.timers.values()][0].delay, 100);
    report.framesDecoded = 1;
    report.keyFramesDecoded = 1;
    report.totalDecodeTime = 0.004;
    timing.setTime(100);
    timing.fireTimer();
    await new Promise(setImmediate);
    assert.equal(timing.timers.size, 0);
    assert.match(timing.logs.at(-1), /video-first-decode-observed.*sampling=100ms frames=1 keyframes=1 total-decode=4.0ms/);

    report.framesDecoded = 0;
    const second = timing.startupBegin();
    timing.startStartupMediaStats(pc, second);
    await new Promise(setImmediate);
    timing.startupMark('first-frame', '', second);
    assert.equal(timing.timers.size, 0);

    const third = timing.startupBegin();
    timing.startStartupMediaStats(pc, third);
    await new Promise(setImmediate);
    timing.setTime(10101);
    timing.fireTimer();
    await new Promise(setImmediate);
    assert.equal(timing.timers.size, 0);
});

test('a late stats response from an earlier play cannot enter the new trace', async () => {
    const timing = mediaTimingFixture();
    const first = timing.startupBegin();
    let resolveStats;
    timing.startStartupMediaStats({
        connectionState: 'connected',
        getStats: () => new Promise(resolve => { resolveStats = resolve; }),
    }, first);
    const second = timing.startupBegin();
    resolveStats(new Map([['video', { type: 'inbound-rtp', kind: 'video', framesDecoded: 1 }]]));
    await new Promise(setImmediate);
    assert.equal(second.marks.size, 0);
    assert.equal(timing.timers.size, 0);
});

test('a prior stats observation cannot suppress native first-frame diagnostics or double-report playback', () => {
    let callback;
    const events = [];
    const code = sdk.slice(sdk.indexOf('function armFirstVideoFrameCallback('), sdk.indexOf('// The startup ICE check'));
    const arm = runInNewContext(code + '\narmFirstVideoFrameCallback;', {
        firstFrameCallbackArmed: false, firstFrameCallbackId: null, edgeTransportRace: null,
        readerGeneration: 1, firstFrameAt: 10,
        startupTrace: {}, lastVideoPlaybackPeer: null, playbackPeer: () => ({}),
        video: { requestVideoFrameCallback: value => { callback = value; return 1; } },
        recordStartupPresentation: () => events.push('presentation'),
        startupMark: name => events.push(name),
        reportPlayOutcome: () => assert.fail('Playback was already reported from stats'),
        activePlaybackPathName: 'edge',
        reportFirstPresentedFrame: path => events.push(path),
    });
    arm(1);
    callback(20, { processingDuration: 0.003 });
    assert.deepEqual(events, ['presentation', 'first-frame', 'edge']);
});

function transportRaceFixture() {
    const calls = [];
    let timeout;
    const section = sdk.slice(sdk.indexOf('function createEdgeTransportRace('), sdk.indexOf('function observeTelemetryIce('));
    const fixture = runInNewContext(`${section}
        let readerGeneration = 1;
        let edgeTransportRace = createEdgeTransportRace('https://edge.example/whep', 1);
        ({ race: edgeTransportRace, invalidate() { readerGeneration++; } });`, {
        setTimeout(fn, delay) { assert.equal(delay, 2500); timeout = fn; return 1; },
        clearTimeout() { timeout = undefined; },
        logSelectedCandidatePair: async pc => pc.sample,
        rememberIceTransport: (url, name) => calls.push(`cache:${name}`),
        console: { log() {} },
    });
    const { race } = fixture;
    for (const name of ['udp', 'tcp']) {
        const reader = { conf: {}, pc: {}, close: () => calls.push(`close:${name}`) };
        race.add(name, reader, () => calls.push(`play:${name}`), () => {});
        fixture[name] = reader;
    }
    async function connect(name, rttMs, protocol = name) {
        const { pc } = fixture[name];
        pc.sample = { rttMs, protocol };
        race.connected(name, pc);
        await Promise.resolve();
    }
    return { ...fixture, calls, connect, expire: () => timeout?.() };
}

test('startup remains concise with no flag or the old debug flag', () => {
    for (const search of ['', '?debug', '?debug=1']) {
        const timing = mediaTimingFixture(search);
        const trace = timing.startupBegin();
        timing.setTime(300);
        timing.startupMark('decision', '', trace);
        timing.startupMark('peer1.attempt1.candidate-host', '', trace);
        timing.setTime(800);
        timing.startupMark('first-frame', '', trace);
        assert.deepEqual(timing.logs, ['[Startup] total 800ms (run=1, decision=+300ms)']);
        assert.equal(trace.marks.get('peer1.attempt1.candidate-host'), 300);
    }
});

test('verbose startup logging works with both orders of duplicate debug parameters', () => {
    for (const search of ['?debug=1&bufferMs=200&debug=verbose', '?debug=verbose&debug=1']) {
        const timing = mediaTimingFixture(search);
        timing.startupMark('decision', '', timing.startupBegin());
        assert.match(timing.logs.at(-1), /\[Startup\] decision/);
    }
});

test('UDP starts without waiting; TCP can win with a substantially better measured RTT before first frame', async () => {
    const f = transportRaceFixture();
    await f.connect('udp', 425);
    assert.deepEqual(f.calls, ['play:udp']);
    await f.connect('tcp', 55);
    assert.deepEqual(f.calls, ['play:udp', 'play:tcp', 'close:udp', 'cache:tcp']);
    assert.equal(f.race.pending(), false);
});

test('keep UDP if TCP advantage is small, missing, on the wrong transport, or offered after first frame', async () => {
    for (const [rtt, protocol, afterFirstFrame] of [[320, 'tcp', false], [null, 'tcp', false], [25, 'udp', false], [25, 'tcp', true]]) {
        const f = transportRaceFixture();
        await f.connect('udp', 425);
        if (afterFirstFrame) f.race.finish();
        await f.connect('tcp', rtt, protocol);
        f.race.finish();
        assert.deepEqual(f.calls, ['play:udp', 'close:tcp', 'cache:udp']);
    }
});

test('failed UDP or a timed-out UDP leg can fall back to connected TCP', async () => {
    for (const fail of [true, false]) {
        const f = transportRaceFixture();
        await f.connect('tcp', 60);
        assert.deepEqual(f.calls, []);
        if (fail) f.race.failed('udp');
        else f.expire();
        assert.deepEqual(f.calls, ['play:tcp', 'close:udp', 'cache:tcp']);
    }
});

test('stop or generation change closes both trial legs and ignores late metrics', async () => {
    for (const stop of [true, false]) {
        const f = transportRaceFixture();
        if (stop) f.race.cancel();
        else { f.invalidate(); f.expire(); }
        await f.connect('udp', 400);
        await f.connect('tcp', 40);
        assert.deepEqual(f.calls, ['close:udp', 'close:tcp']);
    }
});

test('transport cache shares across codec paths on one edge, not across edges, and expires', () => {
    const data = new Map();
    let now = 0;
    const code = sdk.slice(sdk.indexOf('const ICE_TRANSPORT_STORAGE_KEY'), sdk.indexOf('// WHEP prefers UDP'));
    const { read, write } = runInNewContext(`${code}\n({ read: readRememberedIceTransport, write: rememberIceTransport });`, {
        URL, Date: { now: () => now }, localStorage: {
            getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
        },
    });
    write('https://edge.example/one/h264/whep', 'tcp');
    assert.equal(read('https://edge.example/two/hevc/whep'), 'tcp');
    assert.equal(read('https://other.example/two/hevc/whep'), null);
    now = 30 * 60 * 1000;
    assert.equal(read('https://edge.example/two/hevc/whep'), null);
});

test('a losing reader deletes a WHEP session allocated after it was closed', async () => {
    const methods = [];
    let respond;
    const Reader = runInNewContext(`${stunCode}\n${readerCode}\nMediaMTXWebRTCReader;`, {
        URL, RTCPeerConnection: FakePeerConnection,
        RTCSessionDescription: class { constructor(value) { Object.assign(this, value); } },
        console: { log() {}, warn() {}, error() {} }, playbackDebugLog() {},
        fetch(url, { method }) {
            methods.push([method, url]);
            if (method === 'POST') return new Promise(resolve => { respond = resolve; });
            return Promise.resolve({ status: 204 });
        },
    });
    const reader = new Reader({ url: 'https://edge.example/whep', platform: true, transportTrial: 'tcp', transport: 'tcp',
        onConnected: () => assert.fail('closed reader must not activate') });
    await new Promise(setImmediate);
    reader.close();
    respond({ status: 201, headers: { get: () => '/late-session' } });
    await new Promise(setImmediate);
    assert.deepEqual(methods, [['POST', 'https://edge.example/whep'], ['DELETE', 'https://edge.example/late-session']]);
});

class FakePeerConnection {
    constructor(config) {
        this.config = config;
        this.transceivers = [];
        this.connectionState = 'new';
    }
    addTransceiver(kind) {
        const transport = {
            state: 'new',
            addEventListener(event, callback) { this.onStateChange = callback; },
        };
        const transceiver = { receiver: { track: { kind }, transport } };
        this.transceivers.push(transceiver);
        return transceiver;
    }
    getTransceivers() { return this.transceivers; }
    async createOffer() { return { type: 'offer', sdp: 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' }; }
    async setLocalDescription() {
        this.iceGatheringState = 'gathering';
        this.onicegatheringstatechange();
        this.onicecandidate({ candidate: {
            type: 'srflx', protocol: 'udp', sdpMLineIndex: 0,
            candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ srflx',
        } });
    }
    async setRemoteDescription() {
        this.iceConnectionState = 'checking';
        this.oniceconnectionstatechange();
        this.ontrack({ track: { kind: 'video' } });
    }
    close() { this.connectionState = 'closed'; }
}

async function connectReader(onTiming, discovery = {}) {
    const requests = [];
    const timers = new Map();
    let nextTimer = 0;
    let now = 0;
    const headers = [];
    const Reader = runInNewContext(stunCode + '\n' + readerCode + '\nMediaMTXWebRTCReader;', {
        URL,
        Date: class extends Date { static now() { return now; } },
        RTCPeerConnection: FakePeerConnection,
        RTCSessionDescription: class { constructor(value) { Object.assign(this, value); } },
        readRememberedIceTransport: () => 'udp',
        rememberIceTransport() {},
        sdpHasTcp: () => (discovery.candidates?.tcp ?? 0) > 0,
        sdpCandidateCounts: () => discovery.candidates ?? { udp: 1, tcp: 0 },
        preferUdpSdp: value => value,
        tcpOnlySdp: value => value,
        TRANSPORT_STABLE_RESET_MS: 15_000,
        MAX_TRANSPORT_SWITCHES: 2,
        jitteredDelay: value => value,
        clearTimeout: id => timers.delete(id),
        window: { setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; } },
        console: { log() {}, warn() {}, error() {} }, playbackDebugLog() {},
        fetch: async (url, options) => {
            requests.push(options.method);
            headers.push(options.headers);
            return {
                status: options.method === 'POST' ? 201 : (discovery.status ?? 204),
                headers: {
                    get: name => ({
                        location: '/session/test',
                        Link: discovery.link ?? '<stun:stun.example:3478>; rel="ice-server"',
                        'Cache-Control': discovery.cacheControl ?? '',
                    })[name] ?? null,
                },
                text: async () => 'answer',
            };
        },
    });
    async function connect(url = 'https://edge.example/whep', config = discovery.config) {
        let reader;
        await new Promise((resolve, reject) => {
            reader = new Reader({ url, ...config, onTiming, onConnected: resolve, onError: reject });
        });
        return reader;
    }
    return { reader: await connect(), requests, headers, connect, timers, advance: milliseconds => { now += milliseconds; } };
}

test('a trial ICE handshake timeout invokes rollback before scheduling the next attempt', async () => {
    let rolledBack = 0;
    const { reader, timers } = await connectReader(undefined, { config: {
        platform: true,
        onTransportFailure() { rolledBack++; return true; },
    }, candidates: { udp: 1, tcp: 1 } });
    reader.lastAnswerHasTcp = true;
    reader.pendingLayerAfterTransportSwitch = { trial: { from: 2, target: 1 } };
    assert.equal(reader.restartWithTransport('tcp', 1080), true);
    const start = [...timers.values()].find(timer => timer.delay === 0);
    start.callback();
    await new Promise(setImmediate);
    const timeout = [...timers.values()].find(timer => timer.delay === 8000);
    assert.ok(timeout);
    timeout.callback();
    assert.equal(rolledBack, 1);
    assert.equal(reader.state, 'restarting');
});

test('a failed platform peer falls back from its layer transport and retires its old control session', async () => {
    for (const transport of ['tcp', 'udp']) {
        const ended = [];
        const fallback = transport === 'tcp' ? 'udp' : 'tcp';
        const { reader, timers } = await connectReader(undefined, {
            config: { platform: true, transport, layerIcePreference: transport, onSessionEnd: id => ended.push(id) },
            candidates: { tcp: 1, udp: 1 },
        });
        const pc = reader.pc;
        pc.connectionState = 'failed';
        pc.onconnectionstatechange();
        assert.equal(reader.forceTcp, fallback === 'tcp');
        assert.equal(reader.state, 'restarting');
        assert.deepEqual(ended, ['test']);
        [...timers.values()].find(timer => timer.delay === 2000).callback();
        await new Promise(setImmediate);
        assert.equal(reader.forceTcp, fallback === 'tcp');
        assert.notEqual(reader.pc, pc);
        const fallbackPc = reader.pc;
        fallbackPc.connectionState = 'failed';
        fallbackPc.onconnectionstatechange();
        assert.equal(reader.forceTcp, fallback === 'tcp');
        assert.equal(reader.state, 'restarting');
    }
});

test('a WHEP session that never connects times out and falls back transport', async () => {
    const ended = [];
    const { reader, timers } = await connectReader(undefined, {
        config: { platform: true, transport: 'udp', layerIcePreference: 'udp', onSessionEnd: id => ended.push(id) },
        candidates: { tcp: 1, udp: 1 },
    });
    assert.equal(reader.forceTcp, false);
    const timeout = [...timers.values()].find(timer => timer.delay === 8000);
    assert.ok(timeout);
    timeout.callback();
    assert.equal(reader.forceTcp, true);
    assert.equal(reader.state, 'restarting');
    assert.deepEqual(ended, ['test']);
});

test('a mismatched SDP answer does not silently substitute the other protocol', async () => {
    for (const transport of ['tcp', 'udp']) {
        await assert.rejects(connectReader(undefined, {
            config: { platform: true, transport, layerIcePreference: transport },
            candidates: { tcp: Number(transport === 'udp'), udp: Number(transport === 'tcp') },
        }), new RegExp(`did not advertise ${transport.toUpperCase()} ICE`));
    }
});

test('platform WHEP skips OPTIONS and uses only fixed STUN on every codec path', async () => {
    const { reader, connect, requests } = await connectReader(undefined, { config: { platform: true } });
    for (const path of ['hevc/whep', 'h264/whep', 'whep']) {
        const peer = (await connect(`https://edge.example/app/stream/${path}`)).pc;
        assert.deepEqual(Array.from(peer.config.iceServers, server => server.urls), ['stun:stun.pp-cdn.org:3478']);
    }
    assert.equal(reader.pc.config.iceServers[0].urls, 'stun:stun.pp-cdn.org:3478');
    assert.deepEqual(requests, Array.from({ length: 4 }, () => ['POST', 'PATCH']).flat());
});

test('custom direct WHEP retains endpoint authorization and discovered TURN credentials', async () => {
    const { reader, requests, headers } = await connectReader(undefined, {
        config: { token: 'custom-token' },
        link: '<turn:turn.example:3478>; rel="ice-server"; username="viewer"; credential="secret"; credential-type="password"',
    });
    assert.deepEqual(requests, ['OPTIONS', 'POST', 'PATCH']);
    assert.equal(headers[0].Authorization, 'Bearer custom-token');
    assert.equal(headers[1].Authorization, 'Bearer custom-token');
    const [server] = reader.pc.config.iceServers;
    assert.deepEqual(Array.from(server.urls), ['turn:turn.example:3478']);
    assert.equal(server.username, 'viewer');
    assert.equal(server.credential, 'secret');
});

test('STUN discovery cache survives a new signed URL and expires after five minutes', async () => {
    const events = [];
    const fixture = await connectReader(name => events.push(name));
    fixture.reader.close();
    await fixture.connect('https://edge.example/whep?txSecret=renewed');
    assert.equal(fixture.requests.filter(method => method === 'OPTIONS').length, 1);
    assert.ok(events.includes('options-cache-hit'));
    fixture.advance(300_000);
    await fixture.connect();
    assert.equal(fixture.requests.filter(method => method === 'OPTIONS').length, 2);
});

test('private TURN credentials and uncacheable responses always refresh discovery', async () => {
    for (const discovery of [
        { link: '<turn:turn.example:3478>; rel="ice-server"; username="test"; credential="test"; credential-type="password"' },
        { cacheControl: 'no-store' },
        { cacheControl: 'no-cache' },
        { cacheControl: 'max-age=0' },
        { status: 403 },
    ]) {
        const fixture = await connectReader(undefined, discovery);
        await fixture.connect();
        assert.equal(fixture.requests.filter(method => method === 'OPTIONS').length, 2);
    }
});

test('discovery respects endpoint isolation, cache lifetime and failed-session invalidation', async () => {
    const fixture = await connectReader(undefined, { cacheControl: 'public, max-age=1' });
    await fixture.connect('https://another-edge.example/whep');
    await fixture.connect('https://edge.example/another-stream/whep');
    assert.equal(fixture.requests.filter(method => method === 'OPTIONS').length, 3);
    fixture.advance(1000);
    const reader = await fixture.connect();
    assert.equal(fixture.requests.filter(method => method === 'OPTIONS').length, 4);
    reader.pc.connectionState = 'failed';
    reader.pc.onconnectionstatechange();
    await fixture.connect();
    assert.equal(fixture.requests.filter(method => method === 'OPTIONS').length, 5);
});

test('reader diagnostics observe signalling, queued candidates, ICE and DTLS without adding requests', async () => {
    const events = [];
    const { reader, requests } = await connectReader((name, extra, since, attempt) => {
        events.push({ name, since, attempt });
    });
    assert.deepEqual(requests, ['OPTIONS', 'POST', 'PATCH']);
    for (const name of ['options-ready', 'offer-ready', 'local-description-ready',
        'post-headers', 'answer-received', 'remote-description-ready',
        'candidate-srflx', 'candidate-patch1-response', 'ice-checking', 'track-video']) {
        assert.ok(events.some(event => event.name === name), name);
    }
    const transport = reader.pc.getTransceivers()[0].receiver.transport;
    transport.state = 'connecting';
    transport.onStateChange();
    transport.state = 'connected';
    transport.onStateChange();
    reader.pc.iceConnectionState = 'connected';
    reader.pc.oniceconnectionstatechange();
    reader.pc.connectionState = 'connected';
    reader.pc.onconnectionstatechange();
    assert.ok(events.some(event => event.name === 'dtls-video-connected' && event.since === 'dtls-video-connecting'));
    assert.ok(events.some(event => event.name === 'ice-connected' && event.since === 'ice-checking'));
    assert.ok(events.every(event => event.attempt === 1));
});

test('unavailable or failing timing callbacks preserve reader connection', async () => {
    for (const onTiming of [undefined, () => { throw new Error('diagnostic failure'); }]) {
        const { reader, requests } = await connectReader(onTiming);
        assert.equal(reader.state, 'running');
        assert.deepEqual(requests, ['OPTIONS', 'POST', 'PATCH']);
    }
});

test('encoded frame diagnostics preserve media and SEI parsing when a callback fails', () => {
    let transform;
    const timestamps = [];
    const frames = [];
    const code = sdk.slice(sdk.indexOf('function attachSeiTimestampReader('), sdk.indexOf('// Consumes and forwards an encoded-streams'));
    const attach = runInNewContext(code + '\nattachSeiTimestampReader;', {
        TransformStream: class { constructor(callbacks) { transform = callbacks.transform; } },
        findObsAbsTimestamp: () => 12345,
        console: { warn() {} },
    });
    const receiver = {
        createEncodedStreams: () => ({
            readable: { pipeThrough: () => ({ pipeTo: async () => {} }) },
            writable: {},
        }),
    };
    assert.equal(attach(receiver, timestamp => timestamps.push(timestamp), 'h264', () => {
        throw new Error('diagnostic failure');
    }), true);
    const frame = { type: 'key', data: new ArrayBuffer(0) };
    transform(frame, { enqueue: value => frames.push(value) });
    assert.deepEqual(timestamps, [12345]);
    assert.equal(frames[0], frame);
});
