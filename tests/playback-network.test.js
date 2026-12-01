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
