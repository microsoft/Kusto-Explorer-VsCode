// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/*
 * End-to-end diagnostics and completion through the real language server, as the editor
 * receives them. Runs only when a server is published into ./server (npm run build-debug-server);
 * otherwise the suite is skipped, unless KUSTO_REQUIRE_SERVER=1 (as in CI), which makes a missing
 * server a failure. If a server is published but does not start, the suite fails.
 *
 * Schema comes from seeded globalState for a cluster that has no registered connection, so the
 * server never contacts a cluster. Set KUSTO_RUNTIME_LOG to a file path to record what the editor
 * observed (diagnostic transitions, completion order, accepted text) for comparing server builds.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { LanguageClient, Middleware } from 'vscode-languageclient/node';

import type { IServer } from '../../features/server';
import type { ConnectionManager } from '../../features/connectionManager';

const CLUSTER = 'kustoexpfixture.kusto.windows.net';
const DOCUMENT_CONNECTIONS_KEY = 'kusto.documentConnections';
const UNCONNECTED = 'KS204@0:0-0:11#0 ';
const QUIET_MS = 2000;
const SETTLE_TIMEOUT_MS = 15000;

const stormEvents = {
    name: 'StormEvents',
    columns: [{ name: 'State', type: 'string' }, { name: 'DamageProperty', type: 'long' }]
};

function databaseInfo(name: string, tables: unknown[]) {
    return { name, alternateName: '', tables };
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Fails if the command has not finished within `ms`; the command itself keeps running. */
async function commandWithin<T>(ms: number, command: string, ...args: unknown[]): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            Promise.resolve(vscode.commands.executeCommand<T>(command, ...args)),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${command} did not finish within ${Math.round(ms)} ms`)), ms);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function waitUntil<T>(probe: () => T | undefined, timeoutMs: number, what: string | (() => string)): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = probe();
        if (value !== undefined) {
            return value;
        }
        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${typeof what === 'string' ? what : what()}`);
        }
        await sleep(50);
    }
}

function describeDiagnostic(d: vscode.Diagnostic): string {
    const code = typeof d.code === 'object' ? d.code.value : d.code;
    const r = d.range;
    return `${code}@${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}#${d.severity} ${d.message}`;
}

function diagnosticsOf(uri: vscode.Uri): string[] {
    return vscode.languages.getDiagnostics(uri).map(describeDiagnostic);
}

function liveConnectionsOf(manager: ConnectionManager): Map<string, unknown> {
    return (manager as unknown as { documentConnections: Map<string, unknown> }).documentConnections;
}

type ConnectionSnapshot = {
    /** A connection the suite adds before any test, for a document it never opens. */
    seeded: string;
    /** The manager's live entries in order, including the seeded one. */
    live: [string, unknown][];
    /** The stored list; undefined when the key was absent. */
    stored: unknown;
};

/** A JSON copy, so later changes to the objects it came from do not change it. */
function snapshot<T>(value: T): T {
    return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** Runs every step even when an earlier one throws, then throws what failed. */
async function runAll(what: string, steps: (() => unknown)[]): Promise<void> {
    const errors: unknown[] = [];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length === 1) {
        throw errors[0];
    }
    if (errors.length > 1) {
        const details = errors.map(e => e instanceof Error ? e.stack ?? e.message : String(e));
        throw new Error(`${what}: ${errors.length} steps failed:\n${details.join('\n')}`);
    }
}

function labelOf(item: vscode.CompletionItem): string {
    return typeof item.label === 'string' ? item.label : item.label.label;
}

function describeRange(range: vscode.CompletionItem['range']): unknown {
    const fmt = (r: vscode.Range) => `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`;
    if (!range) {
        return null;
    }
    return range instanceof vscode.Range
        ? fmt(range)
        : { inserting: fmt(range.inserting), replacing: fmt(range.replacing) };
}

type Publish = {
    uri: string;
    at: number;
    /** Absent for markers, which record when the test sent the connection or the client sent didOpen/didClose. */
    diagnostics?: string[];
    mark?: string;
};

const SENDING = 'connection sending: ';

/**
 * What settle accepts: the latest diagnostics published for the document after publishes[anchor]
 * satisfy the predicate, and so do the ones the editor shows. Returns the editor's, or undefined.
 */
function acceptedDiagnostics(list: readonly Publish[], uri: string, anchor: number, visible: string[],
    expected: (d: string[]) => boolean): string[] | undefined {
    const latest = list.slice(anchor + 1).filter(p => p.uri === uri && p.diagnostics).pop();
    return latest && expected(latest.diagnostics!) && expected(visible) ? visible : undefined;
}

/** The only diagnostic is KS142 for the column name at 0:20. */
const unknownColumn = (name: string) => (d: string[]) =>
    d.length === 1 && d[0]!.startsWith(`KS142@0:20-0:${20 + name.length}#0 The name '${name}' `);
const isStete = unknownColumn('Stete');

suite('Language Features (real server) Integration Tests', () => {
    let server: IServer;
    let connectionManager: ConnectionManager;
    let context: vscode.ExtensionContext;
    let workDir: string;
    let connections: ConnectionSnapshot | undefined;
    let checkStoreRestored: (() => void) | undefined;
    let tornDown = false;
    const record: Record<string, unknown> = {};
    const events: { uri: string; at: number; diagnostics: string[] }[] = [];
    // Every publishDiagnostics the language client handed to the editor, in arrival order.
    const publishes: Publish[] = [];
    // Every text change to any open document, as "range text" pairs.
    const changes: { uri: string; at: number; edits: string[] }[] = [];
    // Every completion result the language client handed to the editor, in arrival order.
    const completions: { uri: string; at: number; labels: string[] }[] = [];
    // publishIndex is publishes.length at the write, so publishes.slice(publishIndex) came after it.
    const storeWrites: { key: string; at: number; isNull: boolean; publishIndex: number }[] = [];
    let storeOverride: ((key: string, value: unknown) => unknown) | undefined;
    const restore: (() => Thenable<void> | void)[] = [];
    const disposables: vscode.Disposable[] = [];
    const start = Date.now();
    const now = () => Date.now() - start;

    function eventsFor(uri: vscode.Uri) {
        return events.filter(e => e.uri === uri.toString());
    }

    async function undoAll() {
        await runAll('restoring after the suite', restore.splice(0).reverse());
    }

    /** Replaces a client middleware member until the suite ends. */
    function patch<K extends keyof Middleware>(middleware: Middleware, name: K, value: Middleware[K]) {
        const had = Object.prototype.hasOwnProperty.call(middleware, name);
        const prior = middleware[name];
        middleware[name] = value;
        restore.push(() => {
            if (had) {
                middleware[name] = prior;
            } else {
                delete middleware[name];
            }
        });
    }

    /**
     * Waits until the latest diagnostics published for the document, and those the editor shows, both
     * satisfy the predicate, then checks nothing changes them for QUIET_MS; a change after that is not
     * seen. Only publishes after the test last
     * sent the document's connection, and after the publishes index `since` when given, count, so an
     * empty editor before the first publish, or a result from before a reopen, is not taken for the new one.
     */
    async function settle(label: string, uri: vscode.Uri, expected: (d: string[]) => boolean, since = -1): Promise<string[]> {
        const before = eventsFor(uri).length;
        const target = uri.toString();
        const sending = publishes.map(p => p.uri === target && !!p.mark?.startsWith(SENDING)).lastIndexOf(true);
        const anchor = Math.max(sending, since);
        const settled = await waitUntil(
            () => acceptedDiagnostics(publishes, target, anchor, diagnosticsOf(uri), expected),
            SETTLE_TIMEOUT_MS,
            () => `${label} (last: ${JSON.stringify(diagnosticsOf(uri))})`);
        const settledAt = eventsFor(uri).length;
        await sleep(QUIET_MS);
        const transitions = eventsFor(uri).slice(before).map(e => e.diagnostics);
        const late = eventsFor(uri).slice(settledAt).map(e => e.diagnostics);
        record[label] = { settled, transitions, late };
        assert.ok(late.every(d => JSON.stringify(d) === JSON.stringify(settled)),
            `${label}: diagnostics changed after settling on ${JSON.stringify(settled)}: ${JSON.stringify(late)}`);
        assert.deepStrictEqual(diagnosticsOf(uri), settled);
        return settled;
    }

    /**
     * KS204 on StormEvents is the result without a connection. Records how many such publishes came
     * before and after the test sent the connection, and asserts a connected result was published
     * after the last open or connection send, and that none without the connection came after it.
     * An earlier publish, such as the clear on close, does not count as connected.
     */
    function checkConnected(label: string, uri: vscode.Uri, since = 0) {
        const list = publishes.slice(since).filter(p => p.uri === uri.toString());
        const sent = list.findIndex(p => p.mark?.startsWith(SENDING));
        const anchor = list.map(p => !!p.mark && (p.mark.startsWith(SENDING) || p.mark === 'client didOpen')).lastIndexOf(true);
        const connected = list.findIndex((p, i) => i > anchor && p.diagnostics !== undefined && !p.diagnostics.some(d => d.startsWith(UNCONNECTED)));
        const unconnected = list.flatMap((p, i) => p.diagnostics?.some(d => d.startsWith(UNCONNECTED)) ? [i] : []);
        record[`${label}:unconnected`] = {
            beforeConnectionSent: sent < 0 ? null : unconnected.filter(i => i < sent).length,
            beforeConnected: connected < 0 ? null : unconnected.filter(i => i < connected && i > sent).length,
            afterConnected: connected < 0 ? null : unconnected.filter(i => i > connected).length
        };
        assert.ok(anchor >= 0, `${label}: no open or connection send to check against`);
        assert.ok(connected >= 0, `${label}: nothing was published with the connection`);
        assert.deepStrictEqual(unconnected.filter(i => i > connected), [],
            `${label}: a result without the connection was published after one with it`);
    }

    /**
     * Compares the manager's live connections and the stored list with copies taken before the tests,
     * then saves through the manager, as its next connection change would, and checks it writes the
     * live connections from before the tests. Finally drops the seeded connection and puts the stored
     * list back, absent if it was absent.
     */
    async function checkConnectionsRestored(expected: ConnectionSnapshot) {
        const state = context.workspaceState;
        const live = liveConnectionsOf(connectionManager);
        try {
            const restored = {
                live: snapshot([...live]),
                stored: snapshot(state.get(DOCUMENT_CONNECTIONS_KEY)),
                hasKey: state.keys().includes(DOCUMENT_CONNECTIONS_KEY)
            };
            await (connectionManager as unknown as { saveDocumentConnections(): Promise<void> }).saveDocumentConnections();
            const saved = snapshot(state.get(DOCUMENT_CONNECTIONS_KEY));
            record['connections:restored'] = { expected, restored, saved };
            assert.deepStrictEqual(restored.live, expected.live, 'the live connections differ from before the tests');
            assert.deepStrictEqual(restored.stored, expected.stored, 'the stored connections differ from before the tests');
            assert.strictEqual(restored.hasKey, expected.stored !== undefined,
                'the stored connections key is present or absent unlike before the tests');
            assert.deepStrictEqual(saved, expected.live.map(([, connection]) => connection),
                'the next save wrote other connections than the live ones from before the tests');
        } finally {
            live.delete(expected.seeded);
            await state.update(DOCUMENT_CONNECTIONS_KEY, expected.stored);
        }
    }

    async function openKql(name: string, text: string, database: string) {
        const file = path.join(workDir, name);
        fs.writeFileSync(file, text);
        const doc = await vscode.workspace.openTextDocument(file);
        const editor = await vscode.window.showTextDocument(doc);
        await connect(doc.uri, database);
        return { doc, editor, uri: doc.uri };
    }

    async function connect(uri: vscode.Uri, database: string) {
        publishes.push({ uri: uri.toString(), at: now(), mark: `${SENDING}${database}` });
        await connectionManager.setDocumentConnection(uri.toString(), CLUSTER, database);
        publishes.push({ uri: uri.toString(), at: now(), mark: `connection sent: ${database}` });
    }

    /** Closes and reopens the document as a language change does, and checks the client sent didClose and then didOpen. */
    async function reopen(label: string, doc: vscode.TextDocument): Promise<vscode.TextDocument> {
        const uri = doc.uri.toString();
        const since = publishes.length;
        const sent = () => publishes.slice(since).filter(p => p.uri === uri && p.mark?.startsWith('client '));
        const plain = await vscode.languages.setTextDocumentLanguage(doc, 'plaintext');
        const reopened = await vscode.languages.setTextDocumentLanguage(plain, 'kusto');
        await waitUntil(() => sent().some(p => p.mark === 'client didOpen') ? true : undefined, 5000, `${label}: the client to send didOpen`);
        const lifecycle = sent().map(p => p.mark);
        record[`${label}:lifecycle`] = lifecycle;
        assert.deepStrictEqual(lifecycle, ['client didClose', 'client didOpen'], `${label}: expected didClose then didOpen`);
        const opened = publishes.findIndex((p, i) => i >= since && p.uri === uri && p.mark === 'client didOpen');
        await waitUntil(() => publishes.slice(opened + 1).some(p => p.uri === uri && p.diagnostics) ? true : undefined,
            SETTLE_TIMEOUT_MS, `${label}: a publish after didOpen`);
        return reopened;
    }

    suiteSetup(async function () {
        const ext = vscode.extensions.getExtension('ms-kusto.kusto-explorer-vscode')!;
        const serverDir = path.join(ext.extensionPath, 'server');
        if (!fs.existsSync(path.join(serverDir, 'Server.dll'))) {
            assert.notStrictEqual(process.env.KUSTO_REQUIRE_SERVER, '1',
                `KUSTO_REQUIRE_SERVER=1 but no server is published at ${serverDir}; run npm run build-debug-server`);
            this.skip();
        }
        const exports = (ext.isActive ? ext.exports : await ext.activate()) as {
            server: IServer; connectionManager: ConnectionManager;
        };
        // A suiteSetup that times out keeps running after suiteTeardown, so stop before changing anything more.
        const alive = () => assert.ok(!tornDown, 'suiteSetup resumed after suiteTeardown');
        alive();
        assert.ok('client' in exports.server, 'server/Server.dll is published but the language server did not start');
        server = exports.server;
        connectionManager = exports.connectionManager;
        context = (connectionManager as unknown as { context: vscode.ExtensionContext }).context;

        // The client reads its middleware on every publish and document event, so this sees each one as it happens.
        const middleware = (server as unknown as { client: LanguageClient }).client.clientOptions.middleware!;
        const handleDiagnostics = middleware.handleDiagnostics;
        patch(middleware, 'handleDiagnostics', (uri, diagnostics, next) => {
            publishes.push({ uri: uri.toString(), at: now(), diagnostics: diagnostics.map(describeDiagnostic) });
            if (handleDiagnostics) {
                handleDiagnostics(uri, diagnostics, next);
            } else {
                next(uri, diagnostics);
            }
        });
        for (const name of ['didOpen', 'didClose'] as const) {
            const prior = middleware[name];
            patch(middleware, name, (document, next) => {
                publishes.push({ uri: document.uri.toString(), at: now(), mark: `client ${name}` });
                return prior ? prior(document, next) : next(document);
            });
        }
        const provideCompletionItem = middleware.provideCompletionItem;
        patch(middleware, 'provideCompletionItem', async (document, position, completionContext, token, next) => {
            const result = await (provideCompletionItem
                ? provideCompletionItem(document, position, completionContext, token, next)
                : next(document, position, completionContext, token));
            const items = Array.isArray(result) ? result : result?.items ?? [];
            completions.push({ uri: document.uri.toString(), at: now(), labels: items.map(labelOf) });
            return result;
        });

        const globalState = context.globalState;
        const databases = ['Samples', 'Other', 'Volatile', 'Background'];
        const fixtureKeys = [`cluster_info: ${CLUSTER}`, ...databases.map(db => `database_info: ${CLUSTER};${db}`)];
        const priorStore = fixtureKeys.map(key => [key, globalState.get(key)] as const);
        // [key, present, value] for each seeded schema key, copied before the suite changes them.
        const storeEntries = () => snapshot(fixtureKeys.map(key => [key, globalState.keys().includes(key), globalState.get(key)]));
        const storeBefore = storeEntries();
        checkStoreRestored = () => assert.deepStrictEqual(storeEntries(), storeBefore,
            'the seeded schema keys differ from before the suite');
        // The tests connect their own documents. Put back both the stored list and the manager's live
        // map, which the manager writes over the stored list on its next save. The seeded connection,
        // for a document the suite never opens, stands for one the user had, so the check after the
        // tests fails if the live connections are not put back.
        const priorConnections = context.workspaceState.get(DOCUMENT_CONNECTIONS_KEY);
        const liveConnections = liveConnectionsOf(connectionManager);
        const seeded = vscode.Uri.file(path.join(os.tmpdir(), `kusto-lang-features-seed-${process.pid}.kql`)).toString();
        assert.ok(!liveConnections.has(seeded), `${seeded} already has a connection`);
        const storedBefore = snapshot(priorConnections);
        liveConnections.set(seeded, { uri: seeded, cluster: CLUSTER, database: 'Seeded' });
        connections = { seeded, live: snapshot([...liveConnections]), stored: storedBefore };
        const priorLive = new Map(liveConnections);
        const ownUpdate = Object.getOwnPropertyDescriptor(globalState, 'update');
        const update = globalState.update.bind(globalState);
        (globalState as { update: typeof update }).update = (key: string, value: unknown) => {
            if (fixtureKeys.includes(key)) {
                storeWrites.push({ key, at: now(), isNull: value == null, publishIndex: publishes.length });
            }
            return update(key, storeOverride ? storeOverride(key, value) : value);
        };
        // undoAll runs these last first, and runs each one even if another fails.
        restore.push(() => context.workspaceState.update(DOCUMENT_CONNECTIONS_KEY, priorConnections));
        restore.push(() => {
            liveConnections.clear();
            for (const [uri, connection] of priorLive) {
                liveConnections.set(uri, connection);
            }
        });
        for (const [key, value] of priorStore) {
            restore.push(() => update(key, value));
        }
        restore.push(() => {
            if (ownUpdate) {
                Object.defineProperty(globalState, 'update', ownUpdate);
            } else {
                delete (globalState as { update?: unknown }).update;
            }
        });

        await globalState.update(fixtureKeys[0]!, {
            databases: databases.map(name => ({ name, alternateName: '' })),
            plugins: []
        });
        alive();
        await globalState.update(`database_info: ${CLUSTER};Samples`, databaseInfo('Samples', [stormEvents]));
        alive();
        // Same table without State, so a switch to Other is told apart from a dropped connection (KS204).
        await globalState.update(`database_info: ${CLUSTER};Other`,
            databaseInfo('Other', [{ name: 'StormEvents', columns: [stormEvents.columns[1]] }]));
        alive();
        await globalState.update(`database_info: ${CLUSTER};Volatile`, databaseInfo('Volatile', [stormEvents]));
        alive();
        // Only the background refresh test reads this one, so its delayed refresh starts while that test runs.
        await globalState.update(`database_info: ${CLUSTER};Background`, databaseInfo('Background', [stormEvents]));
        alive();

        const samples = await server.getDatabaseInfo(CLUSTER, 'Samples');
        alive();
        assert.strictEqual(samples?.tables?.[0]?.name, 'StormEvents', 'seeded schema was not visible to the server');

        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-lang-features-'));
        disposables.push(vscode.workspace.onDidChangeTextDocument(e => {
            if (e.contentChanges.length > 0) {
                changes.push({
                    uri: e.document.uri.toString(),
                    at: now(),
                    edits: e.contentChanges.map(c => `${describeRange(c.range)} ${JSON.stringify(c.text)}`)
                });
            }
        }));
        disposables.push(vscode.languages.onDidChangeDiagnostics(e => {
            for (const uri of e.uris) {
                events.push({ uri: uri.toString(), at: now(), diagnostics: diagnosticsOf(uri) });
            }
        }));
    });

    teardown(async () => {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    });

    suiteTeardown(async () => {
        tornDown = true;
        await runAll('cleaning up after the suite', [
            () => disposables.forEach(d => d.dispose()),
            undoAll,
            () => checkStoreRestored?.(),
            () => connections && checkConnectionsRestored(connections),
            () => workDir && fs.rmSync(workDir, { recursive: true, force: true }),
            () => {
                const log = process.env.KUSTO_RUNTIME_LOG;
                if (log) {
                    fs.writeFileSync(log, JSON.stringify({ record, events, publishes, changes, completions, storeWrites }, null, 2));
                }
            }
        ]);
    });

    test('completion replaces the partial column and the editor accepts it', async function () {
        this.timeout(60000);
        const { editor, uri } = await openKql('complete.kql', 'StormEvents | where Sta == "TX"', 'Samples');
        await settle('complete:unknown-column', uri, d => d.length === 1 && d[0]!.startsWith('KS142@0:20-0:23#'));
        checkConnected('complete', uri);

        const position = new vscode.Position(0, 23);
        const list = await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider', uri, position);
        const state = list.items.find(i => labelOf(i) === 'State');
        record['complete:provider'] = {
            count: list.items.length,
            first: list.items.slice(0, 10).map(i => ({
                label: labelOf(i), kind: i.kind, sortText: i.sortText, range: describeRange(i.range)
            })),
            state: state && { kind: state.kind, sortText: state.sortText, range: describeRange(state.range) }
        };
        assert.ok(state, 'State is not offered');
        // The server sends insertText without a textEdit, so VS Code derives this pair from the word at the cursor.
        assert.deepStrictEqual(describeRange(state.range), { inserting: '0:20-0:23', replacing: '0:20-0:23' });

        // Accepts through the suggest widget, so the editor picks the item and applies it, not the test.
        editor.selection = new vscode.Selection(position, position);
        const changesOf = (since: number) => changes.slice(since).filter(c => c.uri === uri.toString());
        const offersState = (since: number) =>
            completions.slice(since).some(c => c.uri === uri.toString() && c.labels.includes('State')) ? true : undefined;
        const before = changes.length;
        const requested = completions.length;
        await commandWithin(5000, 'editor.action.triggerSuggest');
        // Whether the widget is showing is not observable through the API; the result the client handed
        // it is. Wait for that, then accept until the first change: until the widget renders the result,
        // acceptSelectedSuggestion does nothing. Which request produced the result is not observed.
        await waitUntil(() => offersState(requested), SETTLE_TIMEOUT_MS,
            'a completion result for this document offering State, recorded after the trigger');
        // A semantic-token refresh can append and delete a space at the end of the line before the accept
        // (forceRefreshSemanticTokens); any other change is the accept, so it must be State replacing Sta.
        const end = editor.document.lineAt(0).text.length;
        const refresh = new Set([`0:${end}-0:${end} " "`, `0:${end}-0:${end + 1} ""`]);
        const acceptBy = now() + 5000;
        let accepted: typeof changes[number] | undefined;
        while (!(accepted = changesOf(before).find(c => c.edits.some(e => !refresh.has(e))))) {
            const remaining = acceptBy - now();
            assert.ok(remaining > 0, 'the suggest widget did not accept State within 5 s of receiving it');
            await commandWithin(remaining, 'acceptSelectedSuggestion');
            await sleep(Math.min(100, remaining));
        }
        record['complete:firstChange'] = accepted;
        assert.deepStrictEqual(accepted.edits, ['0:20-0:23 "State"'], 'the first change after accepting is not State replacing Sta');
        assert.ok(accepted.at <= acceptBy, `State was accepted at ${accepted.at} ms, after the 5 s deadline at ${acceptBy} ms`);
        // The refresh can also follow the accept, so read the text only after the document stops changing.
        await waitUntil(() => {
            const all = changesOf(before);
            return now() - all[all.length - 1]!.at >= 500 ? true : undefined;
        }, 5000, 'the document to stop changing');
        record['complete:accepted'] = {
            edits: changesOf(before).map(c => c.edits),
            text: editor.document.getText(),
            caret: `${editor.selection.active.line}:${editor.selection.active.character}`
        };
        assert.strictEqual(editor.document.getText(), 'StormEvents | where State == "TX"');
        assert.strictEqual(editor.selection.active.character, 25);

        await settle('complete:cleared', uri, d => d.length === 0);
    });

    test('misspelled column is reported and clears once corrected', async function () {
        this.timeout(60000);
        const { editor, uri } = await openKql('misspelled.kql', 'StormEvents | where Stete == "TX"', 'Samples');
        await settle('misspelled:error', uri, isStete);
        checkConnected('misspelled', uri);

        await editor.edit(b => b.replace(new vscode.Range(0, 20, 0, 25), 'State'));
        await settle('misspelled:cleared', uri, d => d.length === 0);
    });

    test('diagnostics survive closing and reopening the document', async function () {
        this.timeout(60000);
        const { doc, uri } = await openKql('reopen.kql', 'StormEvents | where Stete == "TX"', 'Samples');
        await settle('reopen:before', uri, isStete);
        checkConnected('reopen', uri);

        const since = publishes.length;
        await reopen('reopen', doc);
        const opened = publishes.findIndex((p, i) => i >= since && p.uri === uri.toString() && p.mark === 'client didOpen');
        await settle('reopen:after', uri, isStete, opened);
        checkConnected('reopen:after', uri, since);
    });

    test('switching the document database updates and then restores diagnostics', async function () {
        this.timeout(60000);
        const { uri } = await openKql('switch.kql', 'StormEvents | where State == "TX"', 'Samples');
        await settle('switch:samples', uri, d => d.length === 0);
        checkConnected('switch', uri);

        await connect(uri, 'Other');
        await settle('switch:other', uri, unknownColumn('State'));

        await connect(uri, 'Samples');
        await settle('switch:back', uri, d => d.length === 0);
    });

    test('a schema refresh that drops a column reports it', async function () {
        this.timeout(60000);
        const { uri } = await openKql('refresh.kql', 'StormEvents | where State == "TX"', 'Volatile');
        await settle('refresh:before', uri, d => d.length === 0);
        checkConnected('refresh', uri);

        // Refresh clears the stored schema and reloads it; serve the changed schema on that reload.
        const key = `database_info: ${CLUSTER};Volatile`;
        const changed = databaseInfo('Volatile', [{ name: 'StormEvents', columns: [stormEvents.columns[1]] }]);
        storeOverride = (k, value) => k === key && value == null ? changed : value;
        try {
            await server.refreshSchema(CLUSTER, 'Volatile');
            await settle('refresh:after', uri, unknownColumn('State'));
        } finally {
            storeOverride = undefined;
        }
    });

    test('the delayed background schema refresh leaves diagnostics unchanged', async function () {
        this.timeout(90000);
        // The first read from the store schedules the refresh 30 s later. Read Background here rather
        // than through the document: the document path passes its per-document request token to the
        // delayed refresh, and a later request for the same document cancels it, so it does not always run.
        const firstRead = now();
        assert.strictEqual((await server.getDatabaseInfo(CLUSTER, 'Background'))?.tables?.[0]?.name, 'StormEvents');
        const { uri } = await openKql('background.kql', 'StormEvents | where Stete == "TX"', 'Background');
        await settle('background:before', uri, isStete);
        checkConnected('background', uri);

        // The refresh ends by storing what it loaded. The fixture cluster cannot be reached, so it stores
        // null and the server keeps the schema it already had. Nothing before this test reads Background,
        // so that write is this refresh.
        const key = `database_info: ${CLUSTER};Background`;
        const refreshed = await waitUntil(() => storeWrites.find(w => w.key === key && w.isNull && w.at >= firstRead),
            45000, 'the background refresh to store its result');
        record['background:cleared'] = { firstRead, at: refreshed.at };
        // The server does not republish after a background refresh, so there may be no newer result to
        // wait for. This checks the diagnostics are unchanged once the refresh has run, not that the
        // server re-evaluated the document; any publish within QUIET_MS after the refresh must agree.
        await sleep(QUIET_MS);
        const republished = publishes.slice(refreshed.publishIndex).filter(p => p.uri === uri.toString() && p.diagnostics);
        record['background:after'] = { republished: republished.map(p => p.diagnostics), diagnostics: diagnosticsOf(uri) };
        assert.ok(republished.every(p => isStete(p.diagnostics!)),
            `a publish after the background refresh changed the diagnostics: ${JSON.stringify(republished.map(p => p.diagnostics))}`);
        assert.ok(isStete(diagnosticsOf(uri)), `diagnostics after the background refresh: ${JSON.stringify(diagnosticsOf(uri))}`);
        record['background:persisted'] = context.globalState.get(key) ?? null;
    });
});

suite('Language Features settle acceptance', () => {
    const uri = 'file:///a.kql';
    const stete = ['KS142@0:20-0:25#0 The name \'Stete\' does not refer to any known column, table, variable or function.'];
    const opened: Publish = { uri, at: 0, mark: 'client didOpen' };
    const published = (diagnostics: string[], forUri = uri): Publish => ({ uri: forUri, at: 0, diagnostics });

    test('the expected result published after the anchor and shown is accepted', () => {
        assert.deepStrictEqual(acceptedDiagnostics([opened, published(stete)], uri, 0, stete, isStete), stete);
    });

    test('another result published after the anchor is not, though the editor shows the expected one', () => {
        assert.strictEqual(acceptedDiagnostics([opened, published([])], uri, 0, stete, isStete), undefined);
        assert.strictEqual(acceptedDiagnostics([opened, published(stete), published([])], uri, 0, stete, isStete), undefined);
    });

    test('the expected result published before the anchor or for another document is not', () => {
        assert.strictEqual(acceptedDiagnostics([published(stete), opened], uri, 1, stete, isStete), undefined);
        assert.strictEqual(acceptedDiagnostics([opened, published(stete, 'file:///b.kql')], uri, 0, stete, isStete), undefined);
    });

    test('the expected result published is not accepted while the editor shows another', () => {
        assert.strictEqual(acceptedDiagnostics([opened, published(stete)], uri, 0, [], isStete), undefined);
    });
});
