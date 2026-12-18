import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const sdk = readFileSync(new URL('../sdk/pplayer-sdk.js', import.meta.url), 'utf8');

function fixture() {
    const sockets = [];
    const timers = new Map();
    let time = 0;
    let id = 0;
    const schedule = (callback, delay) => { timers.set(++id, { callback, delay }); return id; };
    const clear = key => timers.delete(key);
    const sent = [];
    class Socket {
        static OPEN = 1;
        constructor(url) { this.url = url; sockets.push(this); }
        open() { this.readyState = 1; this.onopen(); }
        send(data) { sent.push(JSON.parse(data)); }
        receive(type, data) { this.onmessage({ data: JSON.stringify({ type, data }) }); }
        close() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
    }
    const start = sdk.indexOf('const CONTROL_WS_RETRY_BASE_MS');
    const end = sdk.indexOf('const STREAM_GONE_MAX_404', start);
    const Client = runInNewContext(sdk.slice(start, end) + '\nMMXControlClient;', {
        URL, WebSocket: Socket, Date: { now: () => time },
        crypto: { randomUUID: () => 'test-id' },
        setTimeout: schedule, setInterval: schedule, clearTimeout: clear, clearInterval: clear,
        jitteredDelay: ms => ms, playbackDebugLog() {}, console: { warn() {}, error() {} },
    });
    const events = [];
    const client = new Client('https://[2001:db8::1]:8443/app/stream/whep', 'one', {
        onConnected: () => events.push('connected'), onDisconnected: () => events.push('disconnected'),
    });
    return { client, sockets, sent, events, timers, advance(ms) { time += ms; }, fire(delay) {
        const entry = [...timers].find(([, timer]) => timer.delay === delay);
        assert.ok(entry, `missing timer ${delay}`);
        timers.delete(entry[0]);
        entry[1].callback();
    } };
}

test('failed reconnects do not give up and a fresh track snapshot restores readiness', () => {
    const f = fixture();
    const first = f.sockets[0];
    assert.match(first.url, /^wss:\/\/\[2001:db8::1\]:8443\//);
    first.open();
    assert.equal(f.client.ready, false);
    first.receive('TRACKS_INFO', { tracks: [], active_track_id: 2 });
    assert.equal(f.client.ready, true);
    first.close();
    for (const delay of [1000, 2000, 4000, 8000, 15000]) {
        f.fire(delay);
        f.sockets.at(-1).close();
    }
    f.fire(15000);
    const recovered = f.sockets.at(-1);
    recovered.open();
    recovered.receive('TRACKS_INFO', { tracks: [], active_track_id: 1 });
    assert.equal(f.client.ready, true);
    first.close();
    assert.equal(f.client.ws, recovered);
    recovered.close();
    assert.ok([...f.timers.values()].some(timer => timer.delay === 1000));
    f.client.close();
    assert.equal(f.timers.size, 0);
    assert.equal(f.events.filter(event => event === 'connected').length, 2);
});

test('ice renegotiation reuses the control socket via detach and attach', async () => {
    const f = fixture();
    const first = f.sockets[0];
    first.open();
    first.receive('TRACKS_INFO', { tracks: [], active_track_id: 1 });
    assert.equal(f.client.ready, true);

    const detached = f.client.detach();
    assert.equal(f.sent.at(-1).type, 'DETACH_SESSION');
    first.receive('DETACHED', {});
    await detached;

    const rebound = [];
    f.client.rebind('https://[2001:db8::1]:8443/app/stream/whep?initialHeight=360', 'two', {
        onConnected: () => rebound.push('connected'),
        onTracksInfo: () => rebound.push('tracks'),
    });
    assert.equal(f.sockets.length, 1);
    assert.equal(f.sent.at(-1).type, 'ATTACH_SESSION');
    assert.equal(f.sent.at(-1).data.session_id, 'two');
    assert.match(f.client.wsUrl, /session_id=two/);
    assert.equal(f.client.ready, false);

    first.receive('TRACKS_INFO', { tracks: [], active_track_id: 2 });
    assert.equal(f.client.ready, true);
    assert.deepEqual(rebound, ['connected', 'tracks']);
    assert.equal(f.sockets.length, 1);
    assert.equal(f.client.ws, first);
});

test('a detached control socket suppresses commands and reports until the new session attaches', async () => {
    const f = fixture();
    const first = f.sockets[0];
    first.open();
    first.receive('TRACKS_INFO', { tracks: [], active_track_id: 1 });

    const detached = f.client.detach();
    assert.equal(f.client.ready, false);
    const beforeDetach = f.sent.length;
    f.client.selectLayer(2, 'manual');
    f.client.setABRMode(true);
    f.client.setMediaState({ video: 'resumed' });
    f.client.sendLatencyReport({ fps: 30 });
    assert.equal(f.sent.length, beforeDetach);

    first.receive('DETACHED', {});
    await detached;
    f.client.rebind('https://[2001:db8::1]:8443/app/stream/whep?initialHeight=720', 'two', {});
    assert.equal(f.sent.at(-1).type, 'ATTACH_SESSION');
    const afterAttach = f.sent.length;
    f.client.selectLayer(2, 'manual');
    f.client.sendLatencyReport({ fps: 30 });
    assert.equal(f.sent.length, afterAttach);

    first.receive('TRACKS_INFO', { tracks: [], active_track_id: 2 });
    assert.equal(f.client.ready, true);
    f.client.sendLatencyReport({ fps: 30 });
    assert.equal(f.sent.at(-1).type, 'LATENCY_REPORT');
});

test('a silent handshake or half-open control socket is retried', () => {
    const f = fixture();
    f.fire(15000);
    f.fire(1000);
    const second = f.sockets.at(-1);
    second.open();
    second.receive('TRACKS_INFO', []);
    f.advance(46000);
    f.fire(10000);
    assert.equal(f.client.ready, false);
    f.fire(1000);
    assert.equal(f.sockets.length, 3);
});
