import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');
const timingCode = sdk.slice(sdk.indexOf('function startupBegin()'), sdk.indexOf('function tokenCacheKey('));
const readerCode = sdk.slice(sdk.indexOf('const STREAM_GONE_MAX_404'), sdk.indexOf('exports["MMXControlClient"]'));

test('startup timing isolates overlapping plays and measures from a zero clock', () => {
    let now = 0;
    const logs = [];
    const timing = runInNewContext(`
        let startupSequence = 0;
        let startupTrace = null;
        ${timingCode}
        ({ startupBegin, startupMark });
    `, { performance: { now: () => now }, console: { log: text => logs.push(text) } });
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

class FakePeerConnection {
    constructor() {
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

async function connectReader(onTiming) {
    const requests = [];
    const Reader = runInNewContext(readerCode + '\nMediaMTXWebRTCReader;', {
        URL,
        RTCPeerConnection: FakePeerConnection,
        RTCSessionDescription: class { constructor(value) { Object.assign(this, value); } },
        readRememberedIceTransport: () => 'udp',
        rememberIceTransport() {},
        sdpHasTcp: () => false,
        preferUdpSdp: value => value,
        TRANSPORT_STABLE_RESET_MS: 15_000,
        window: { setTimeout: () => 1 },
        console: { log() {}, warn() {}, error() {} },
        fetch: async (url, options) => {
            requests.push(options.method);
            return {
                status: options.method === 'POST' ? 201 : 204,
                headers: { get: name => name === 'location' ? '/session/test' : null },
                text: async () => 'answer',
            };
        },
    });
    let reader;
    await new Promise((resolve, reject) => {
        reader = new Reader({ url: 'https://edge.example/whep', onTiming, onConnected: resolve, onError: reject });
    });
    return { reader, requests };
}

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
