// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test, vi } from 'vitest';
import { buildDatabaseInfo } from '../../features/kustoResponse.ts';
import { waitForCaller, WebLanguageManager } from '../../web/language/manager.ts';
import { startWorker } from '../../web/language/worker.ts';

// Exercise the real typed client. Only the nested worker is simulated so that
// we can stop a reply between a mutation and the next read.
function host(t, intercept, capabilities = ['setGlobals', 'setDocumentContext', 'getDiagnostics']) {
    const workers = [];
    const messages = [];
    class Worker extends EventTarget {
        constructor(url) {
            super();
            this.url = url;
            workers.push(this);
            this.id = workers.length;
            this.stopped = false;
            this.contexts = new Map();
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
            if (intercept?.(this, op, id, params)) return;
            if (op === 'setDocumentContext') this.contexts.set(params.uri, params.database);
            if (op === 'closeDocument') this.contexts.delete(params.uri);
            const result = op === 'handshake' ? { ...params, capabilities }
                : op === 'getDiagnostics' ? [{ message: this.contexts.get(params.uri) }] : params;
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

const databases = ['A', 'B'].map(name => ({ name, tables: [] }));
const cluster = 'cluster.example';
const snapshot = (name, entries = databases) => ({
    uri: 'file:///query.kql', version: 1, operation: 'getDiagnostics', text: () => 'T', current: () => true,
    cluster, database: entries.find(db => db.name === name),
    schema: { domain: '.example', serverKind: 'Engine', clusters: [{ name: cluster, databases: entries }] },
});
const read = (doc, timeoutMs) => doc.getDiagnostics({ timeoutMs });

test('shares globals but binds each document, including after switches, disconnect and reopen', async t => {
    const { manager, messages } = host(t);
    const a = snapshot('A');
    const b = { ...snapshot('B'), uri: 'file:///other.kql' };
    const answers = await Promise.all([a, b, a, snapshot('B'), b, { ...a, cluster: null, database: null }]
        .map(input => manager.read(input, read)));
    assert.deepEqual(answers.map(items => items[0].message), ['A', 'B', 'A', 'B', 'B', null]);
    await manager.close(a.uri);
    assert.deepEqual(await manager.read(a, read), [{ message: 'A' }]);
    const ops = messages.map(([, op]) => op);
    assert.equal(ops.filter(op => op === 'setGlobals').length, 2);
    assert.equal(ops.filter(op => op === 'getDiagnostics').length, 7);
    assert.deepEqual(ops.slice(-4), ['closeDocument', 'openDocument', 'setDocumentContext', 'getDiagnostics']);
    assert.ok(!ops.includes('setSchema'));
});

test('projects cached REST metadata and promotes databases without dropping confirmed members', async t => {
    const globals = [];
    const { manager } = host(t, (_, op, _id, params) => {
        if (op === 'setGlobals') globals.push(params);
    });
    const info = buildDatabaseInfo('A', {
        identity: { DatabaseName: 'A', PrettyName: 'Alias' },
        entities: [
            { EntityType: 'Table', EntityName: 'T', CslOutputSchema: 'Id:long', DocString: 'values', Folder: 'UI' },
            { EntityType: 'ExternalTable', EntityName: 'Ext', CslOutputSchema: 'Key:guid' },
            { EntityType: 'MaterializedView', EntityName: 'MV', CslOutputSchema: 'Total:long' },
            { EntityType: 'StoredQueryResult', EntityName: 'Stored', CslOutputSchema: 'At:datetime' },
            { EntityType: 'Function', EntityName: 'F', CslInputSchema: '(x:long)', Content: '{ T | where Id == x }' },
            { EntityType: 'EntityGroup', EntityName: 'Group', Content: 'entity_group [T, Ext]' },
            { EntityType: 'Graph', EntityName: 'G', Content: JSON.stringify({ Definition: { Steps: [
                { Kind: 'AddNodes', Query: 'N' }, { Kind: 'AddEdges', Query: 'E' },
            ] } }) },
        ],
        materializedViews: [{ Name: 'MV', SourceTable: 'T', Query: 'T | summarize Total=count()' }],
        graphSnapshots: [{ ModelName: 'G', Snapshots: ['s1'] }],
    });
    const entries = [info, databases[1]];
    await manager.read(snapshot('A', entries), read);
    await manager.read(snapshot('B', entries), read);
    const [a, lazy] = globals[0].clusters[0].databases;
    assert.equal(globals[0].domain, '.example');
    assert.equal(globals[0].serverKind, 'Engine');
    assert.equal(a.alternateName, 'Alias');
    assert.deepEqual(a.tables, [{ name: 'T', columns: [{ name: 'Id', type: 'long' }], description: 'values' }]);
    assert.deepEqual(a.externalTables[0].columns, [{ name: 'Key', type: 'guid' }]);
    assert.equal(a.materializedViews[0].query, 'T | summarize Total=count()');
    assert.deepEqual(a.storedQueryResults[0].columns, [{ name: 'At', type: 'datetime' }]);
    assert.deepEqual(a.functions[0], { name: 'F', parameters: '(x:long)', body: '{ T | where Id == x }', description: null });
    assert.deepEqual(a.entityGroups[0].members, ['T', 'Ext']);
    assert.deepEqual(a.graphModels[0], { name: 'G', nodes: ['N'], edges: ['E'], snapshots: ['s1'] });
    assert.equal(lazy.isOpen, true);
    assert.deepEqual(globals[1].clusters[0].databases[0], a);
    assert.deepEqual(globals[1].clusters[0].databases[1].tables, []);
});

test('distinguishes equal database names across clusters and replaces refreshed metadata', async t => {
    const contexts = [];
    const globals = [];
    const { manager } = host(t, (_, op, _id, params) => {
        if (op === 'setGlobals') globals.push(params);
        if (op === 'setDocumentContext') contexts.push([params.cluster, params.database]);
    });
    const a = snapshot('A');
    const other = { name: 'A', tables: [{ name: 'T', columns: [{ name: 'old', type: 'long' }] }] };
    const second = { name: 'other.example', databases: [other] };
    a.schema.clusters.push(second);
    const b = { ...a, cluster: second.name, database: other };
    await manager.read(a, read);
    await manager.read(b, read);
    const refreshed = { name: 'A', tables: [{ name: 'T', columns: [{ name: 'new', type: 'bool' }] }] };
    await manager.read({
        ...b, database: refreshed,
        schema: { ...b.schema, clusters: [a.schema.clusters[0], { ...second, databases: [refreshed] }] },
    }, read);
    assert.deepEqual(contexts, [[cluster, 'A'], [second.name, 'A']]);
    assert.deepEqual(globals.at(-1).clusters[1].databases[0].tables[0].columns, [{ name: 'new', type: 'bool' }]);
});

test('unsupported metadata never triggers a legacy read', async t => {
    const { manager, messages } = host(t);
    const input = snapshot('A');
    input.schema.serverKind = 'Unsupported';
    await assert.rejects(manager.read(input, read), /Unsupported Kusto server kind/);
    const invalid = { name: 'A', tables: [], graphModels: [{ name: 'G', model: '{"Definition":{"Steps":[{"Kind":"Other"}]}}' }] };
    await assert.rejects(manager.read(snapshot('A', [invalid]), read), /Unsupported graph step/);
    assert.deepEqual(messages, [[1, 'handshake']]);
});

test.for(['setGlobals', 'setDocumentContext'])('requires %s before writing globals', async (missing, t) => {
    const capabilities = ['setGlobals', 'setDocumentContext', 'getDiagnostics', 'setSchema'].filter(name => name !== missing);
    const { manager, messages } = host(t, undefined, capabilities);
    await assert.rejects(manager.read(snapshot('A'), read), { message: `Kusto worker does not support ${missing}.` });
    assert.deepEqual(messages, [[1, 'handshake']]);
});

const editorReads = {
    getQuickInfo: (doc, timeoutMs) => doc.getQuickInfo(0, { version: doc.version, timeoutMs }),
    getClassifications: (doc, timeoutMs) => doc.getClassifications(0, 1, { version: doc.version, timeoutMs }),
    getOutlines: (doc, timeoutMs) => doc.getOutlines({ version: doc.version, timeoutMs }),
};

test.for(Object.keys(editorReads))('missing %s does not send an unsupported operation or disable diagnostics', async (operation, t) => {
    const { manager, messages } = host(t);
    await assert.rejects(manager.read({ ...snapshot('A'), operation }, editorReads[operation]),
        { message: `Kusto worker does not support ${operation}.` });
    assert.deepEqual(messages, [[1, 'handshake']]);
    assert.deepEqual(await manager.read(snapshot('A'), read), [{ message: 'A' }]);
});

test.for(['getQuickInfo', 'getClassifications'])('%s drops a late answer after a database switch', async (operation, t) => {
    const held = Promise.withResolvers();
    const versions = [];
    const { manager, messages } = host(t, (worker, op, id, params) => {
        if (op === operation) {
            versions.push(params.version);
            const database = worker.contexts.get(params.uri);
            const result = op === 'getQuickInfo' ? { items: [{ kind: 'Table', text: database }] }
                : [{ start: params.start, end: params.end, kind: database === 'A' ? 'Table' : 'Function' }];
            const reply = () => worker.send({ id, ok: true, result });
            if (database === 'A') held.resolve(reply);
            else reply();
            return true;
        }
    }, ['setGlobals', 'setDocumentContext', operation]);
    let selected = 'A';
    const first = manager.read({ ...snapshot('A'), operation, current: () => selected === 'A' }, editorReads[operation]);
    const release = await held.promise;
    selected = 'B';
    const next = manager.read({ ...snapshot('B'), operation }, editorReads[operation]);
    release();
    assert.equal(await first, undefined);
    assert.deepEqual(await next, operation === 'getQuickInfo' ? { items: [{ kind: 'Table', text: 'B' }] }
        : [{ start: 0, end: 1, kind: 'Function' }]);
    assert.deepEqual(versions, [1, 1]);
    assert.deepEqual(messages.slice(-2), [[1, 'setDocumentContext'], [1, operation]]);
});

test('outlines need no schema and suppress obsolete document versions', async t => {
    const held = Promise.withResolvers();
    const { manager, messages } = host(t, (worker, op, id, params) => {
        if (op === 'getOutlines') {
            const result = [{ start: 0, end: params.version === 1 ? 3 : 4, collapsedText: 'T' }];
            const reply = () => worker.send({ id, ok: true, result });
            if (params.version === 1) held.resolve(reply);
            else reply();
            return true;
        }
    }, ['getOutlines']);
    let version = 1;
    const input = { uri: 'file:///fold.kql', operation: 'getOutlines', version, text: () => 'T\nx', current: () => version === 1 };
    const first = manager.read(input, editorReads.getOutlines);
    const release = await held.promise;
    version++;
    release();
    assert.equal(await first, undefined);
    const fresh = await manager.read({ ...input, version, text: () => 'T\nxy', current: () => true }, editorReads.getOutlines);
    assert.deepEqual(fresh, [{ start: 0, end: 4, collapsedText: 'T' }]);
    assert.deepEqual(messages.map(([, op]) => op), ['handshake', 'openDocument', 'getOutlines', 'updateDocument', 'getOutlines']);
});

test('cancelling a pending hover detaches the caller and a reopened URI uses a fresh handle', async t => {
    const held = Promise.withResolvers();
    const { manager, messages } = host(t, (worker, op, id, params) => {
        if (op === 'getQuickInfo') {
            const database = worker.contexts.get(params.uri);
            const reply = () => worker.send({ id, ok: true, result: { items: [{ kind: 'Database', text: database }] } });
            if (database === 'A') held.resolve(reply);
            else reply();
            return true;
        }
    }, ['setGlobals', 'setDocumentContext', 'getQuickInfo']);
    const a = { ...snapshot('A'), operation: 'getQuickInfo' };
    let cancel;
    const dispose = vi.fn();
    const token = { onCancellationRequested(listener) { cancel = listener; return { dispose }; } };
    const first = waitForCaller(token, current => manager.read({ ...a, current }, editorReads.getQuickInfo));
    const release = await held.promise;
    cancel();
    assert.equal(await first, undefined);
    assert.equal(dispose.mock.calls.length, 1);
    const close = manager.close(a.uri);
    const next = manager.read({ ...snapshot('B'), operation: 'getQuickInfo' }, editorReads.getQuickInfo);
    release();
    await close;
    assert.deepEqual(await next, { items: [{ kind: 'Database', text: 'B' }] });
    assert.deepEqual(messages.slice(-5).map(([, op]) => op),
        ['closeDocument', 'setGlobals', 'openDocument', 'setDocumentContext', 'getQuickInfo']);
});

test('a refused schema cannot publish the previous database; another valid request can proceed', async t => {
    let refuse = false;
    const { manager, messages } = host(t, (worker, op, id) => {
        if (op === 'setGlobals' && refuse) {
            worker.send({ id, ok: false, error: { code: 'schema-error', message: 'bad column' } });
            return true;
        }
    });
    const a = snapshot('A');
    await manager.read(a, read);
    refuse = true;
    await assert.rejects(manager.read(snapshot('B'), read), { code: 'schema-error' });
    assert.equal(messages.at(-1)[1], 'setGlobals');
    assert.deepEqual(await manager.read(a, read), [{ message: 'A' }]);
    refuse = false;
    assert.deepEqual(await manager.read(snapshot('B'), read), [{ message: 'B' }]);
});

test('a switch while context is pending skips the old read and rebinds unchanged text', async t => {
    const held = Promise.withResolvers();
    const { manager, messages } = host(t, (worker, op, id, params) => {
        if (op === 'setDocumentContext' && params.database === 'A') {
            held.resolve(() => {
                worker.contexts.set(params.uri, params.database);
                worker.send({ id, ok: true, result: { uri: params.uri, version: 1 } });
            });
            return true;
        }
    });
    let selected = 'A';
    const first = manager.read({ ...snapshot('A'), current: () => selected === 'A' }, read);
    const release = await held.promise;
    selected = 'B';
    const second = manager.read(snapshot('B'), read);
    release();
    assert.equal(await first, undefined);
    assert.deepEqual(await second, [{ message: 'B' }]);
    assert.equal(messages.filter(([, op]) => op === 'getDiagnostics').length, 1);
    assert.equal(messages.filter(([, op]) => op === 'openDocument').length, 1);
});

test('a switched document does not publish an old read or reuse an unacknowledged context', async t => {
    const held = Promise.withResolvers();
    let rejectContext = true;
    const { manager, messages } = host(t, (worker, op, id, params) => {
        if (op === 'getDiagnostics' && worker.contexts.get(params.uri) === 'A') {
            held.resolve(() => worker.send({ id, ok: true, result: [{ message: 'old A' }] }));
            return true;
        }
        if (op === 'setDocumentContext' && params.database === 'B' && rejectContext) {
            worker.send({ id, ok: false, error: { code: 'invalid-request', message: 'context refused' } });
            return true;
        }
    });
    let selected = 'A';
    const first = manager.read({ ...snapshot('A'), current: () => selected === 'A' }, read);
    const release = await held.promise;
    selected = 'B';
    release();
    assert.equal(await first, undefined);
    await assert.rejects(manager.read(snapshot('B'), read), { code: 'invalid-request' });
    assert.equal(messages.at(-1)[1], 'setDocumentContext');
    rejectContext = false;
    assert.deepEqual(await manager.read(snapshot('B'), read), [{ message: 'B' }]);
    assert.deepEqual(messages.slice(-2), [[1, 'setDocumentContext'], [1, 'getDiagnostics']]);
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
    assert.deepEqual(messages.slice(-5), [[2, 'handshake'], [2, 'setGlobals'], [2, 'openDocument'],
        [2, 'setDocumentContext'], [2, 'getDiagnostics']]);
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
    assert.deepEqual(messages.map(([, op]) => op), ['handshake', 'setGlobals', 'openDocument', 'setDocumentContext', 'getDiagnostics']);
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
        if (worker.id === 2 && op === 'setGlobals') {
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
