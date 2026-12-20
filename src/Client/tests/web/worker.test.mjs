// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test, vi } from 'vitest';
import { waitForCaller, WebLanguageManager } from '../../web/language/manager.ts';
import { startWorker } from '../../web/language/worker.ts';

// Exercise the real typed client. Only the nested worker is simulated so that
// we can stop a reply between a mutation and the next read.
function host(t, intercept) {
    const workers = [];
    const messages = [];
    class Worker extends EventTarget {
        constructor(url) {
            super();
            this.url = url;
            workers.push(this);
            this.id = workers.length;
            this.stopped = false;
            setImmediate(() => {
                this.ready = true;
                this.send({ type: 'ready' });
            });
        }
        send(data) {
            this.dispatchEvent(new MessageEvent('message', { data }));
        }
        postMessage(json) {
            assert.ok(this.ready, 'typed service posted before worker import completed');
            const { id, op, params } = JSON.parse(json);
            messages.push([this.id, op]);
            if (intercept?.(this, op, id)) return;
            const result = op === 'getDiagnostics' ? [{ message: this.database }] : params;
            if (op === 'setSchema') this.database = params.database.name;
            this.send({ id, ok: true, result });
        }
        terminate() {
            this.stopped = true;
        }
    }
    vi.stubGlobal('Worker', Worker);
    const manager = new WebLanguageManager(options => startWorker('https://example.test/worker.mjs', options));
    t.onTestFinished(() => {
        manager.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });
    return { manager, workers, messages };
}

const snapshot = name => ({
    uri: 'file:///query.kql', version: 1, database: { name, tables: [] }, text: () => 'T', current: () => true,
});
const read = (doc, timeoutMs) => doc.getDiagnostics({ timeoutMs });

test('waits for ready, requests fresh answers and rebinds before each database change', async t => {
    const { manager, messages } = host(t);
    const a = snapshot('A');
    const first = manager.read(a, read);
    const answers = await Promise.all([first, manager.read(a, read), manager.read(snapshot('B'), read)]);
    assert.deepEqual(answers.map(items => items[0].message), ['A', 'A', 'B']);
    await manager.close(a.uri);
    await manager.read(a, read);
    assert.deepEqual(messages.map(([, op]) => op), ['handshake', 'setSchema', 'openDocument', 'getDiagnostics',
        'getDiagnostics', 'setSchema', 'getDiagnostics', 'closeDocument', 'setSchema', 'openDocument', 'getDiagnostics']);
});

test('a refused schema cannot publish the previous database; another valid request can proceed', async t => {
    let refuse = false;
    const { manager, messages } = host(t, (worker, op, id) => {
        if (op === 'setSchema' && refuse) {
            worker.send({ id, ok: false, error: { code: 'schema-error', message: 'bad column' } });
            return true;
        }
    });
    const a = snapshot('A');
    await manager.read(a, read);
    refuse = true;
    await assert.rejects(manager.read(snapshot('B'), read), { code: 'schema-error' });
    assert.equal(messages.at(-1)[1], 'setSchema');
    assert.deepEqual(await manager.read(a, read), [{ message: 'A' }]);
});

test('drops an answer after an edit; the next read uses the new version', async t => {
    const a = snapshot('A');
    const { manager, messages } = host(t, (_, op) => {
        if (op === 'getDiagnostics') a.current = () => false;
    });
    assert.equal(await manager.read(a, read), undefined);
    assert.deepEqual(await manager.read({ ...a, version: 2, current: () => true }, read), [{ message: 'A' }]);
    assert.deepEqual(messages.slice(-2), [[1, 'updateDocument'], [1, 'getDiagnostics']]);
});

test('silent write expires without another reader and replays once on a replacement', async t => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stalled = Promise.withResolvers();
    const { manager, workers, messages } = host(t, (worker, op) => {
        if (worker.id === 1 && op === 'openDocument') {
            stalled.resolve();
            return true;
        }
    });
    const result = manager.read(snapshot('A'), read);
    await stalled.promise;
    vi.advanceTimersByTime(5001);
    assert.deepEqual(await result, [{ message: 'A' }]);
    assert.equal(workers[0].stopped, true);
    assert.equal(resolveObjectURL(workers[0].url), undefined);
    assert.ok(resolveObjectURL(workers[1].url));
    assert.deepEqual(messages.slice(-4), [[2, 'handshake'], [2, 'setSchema'], [2, 'openDocument'], [2, 'getDiagnostics']]);
});

test('cancellation detaches one caller without abandoning an in-flight write', async t => {
    const held = Promise.withResolvers();
    const { manager, messages } = host(t, (worker, op, id) => {
        if (op === 'openDocument') {
            held.resolve(() => worker.send({ id, ok: true, result: { version: 1 } }));
            return true;
        }
    });
    const a = snapshot('A');
    let cancel;
    const dispose = vi.fn();
    const token = { onCancellationRequested(listener) { cancel = listener; return { dispose }; } };
    const first = waitForCaller(token, current => manager.read({ ...a, current }, read));
    const release = await held.promise;
    const second = manager.read(a, read);
    cancel();
    assert.equal(await first, undefined);
    assert.equal(dispose.mock.calls.length, 1);
    release();
    assert.deepEqual(await second, [{ message: 'A' }]);
    assert.deepEqual(messages.map(([, op]) => op), ['handshake', 'setSchema', 'openDocument', 'getDiagnostics']);
});

test('a caller can time out before worker acquisition and cannot publish later', async t => {
    vi.useFakeTimers();
    t.onTestFinished(() => vi.useRealTimers());
    const pending = Promise.withResolvers();
    let current;
    const call = waitForCaller(undefined, active => {
        current = active;
        return pending.promise;
    });
    vi.advanceTimersByTime(20001);
    await assert.rejects(call, /timed out/);
    assert.equal(current(), false);
    pending.resolve();
    assert.equal(vi.getTimerCount(), 0);
});

test('recovery has one deadline across startup, replay and retry', async t => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stalled = Promise.withResolvers();
    const { manager, workers } = host(t, (worker, op) => {
        if (worker.id === 1 && op === 'getDiagnostics') {
            worker.dispatchEvent(new Event('error'));
            return true;
        }
        if (worker.id === 2 && op === 'handshake') vi.advanceTimersByTime(14000);
        if (worker.id === 2 && op === 'setSchema') {
            stalled.resolve();
            return true;
        }
    });
    const call = manager.read(snapshot('A'), read);
    await stalled.promise;
    vi.advanceTimersByTime(1001);
    await assert.rejects(call, { code: 'timeout', timeoutMs: 1000 });
    assert.deepEqual(workers.map(w => w.stopped), [true, true]);
});

test('failed recovery pauses the queue until explicit re-entry', async t => {
    const { manager, workers } = host(t, (worker, op) => {
        if (worker.id < 3 && op === 'getDiagnostics') {
            worker.dispatchEvent(new Event('error'));
            return true;
        }
    });
    const a = snapshot('A');
    await assert.rejects(manager.read(a, read), { code: 'worker-failed' });
    assert.equal(await manager.read(a, read), undefined);
    assert.deepEqual(workers.map(w => w.stopped), [true, true]);
    manager.resume();
    assert.deepEqual(await manager.read(a, read), [{ message: 'A' }]);
});
