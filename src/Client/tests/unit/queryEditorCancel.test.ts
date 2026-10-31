// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, it, expect, vi } from 'vitest';

const window = vi.hoisted(() => ({
    activeTextEditor: undefined as unknown,
    setStatusBarMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    withProgress: (_options: unknown, task: () => Promise<unknown>) => task(),
}));

// QueryEditor's constructor wires up many vscode registrations this test doesn't exercise,
// so everything except the window members above is an inert stub.
vi.mock('vscode', () => {
    const stub = (): unknown => new Proxy(function () { /* stub */ }, {
        get: (_target, property) =>
            property === 'then' ? undefined
            : property === Symbol.iterator ? function* () { /* empty */ }
            : stub(),
        apply: () => stub(),
        construct: () => stub() as object,
    });
    const windowWithStubs = new Proxy(window, {
        get: (target, property) => property in target ? target[property as keyof typeof target] : stub(),
    });
    const names = ['CodeLens', 'commands', 'DocumentDropOrPasteEditKind', 'DocumentPasteEdit', 'EventEmitter', 'languages',
        'Position', 'ProgressLocation', 'Range', 'Selection', 'StatusBarAlignment', 'TextEdit', 'workspace'];
    return { ...Object.fromEntries(names.map(name => [name, stub()])), window: windowWithStubs };
});

import { QueryEditor } from '../../features/queryEditor';
import { NullServer } from '../../features/server';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

describe('QueryEditor cancel', () => {
    it('never sends a query cancelled while its connection is being resolved', async () => {
        const connection = deferred<{ cluster: string; database: string }>();
        const server = Object.assign(new NullServer(), {
            runQuery: vi.fn(async () => ({})),
            cancelQuery: vi.fn(async () => ({ found: false })),
        });
        const connections = { getDocumentConnection: vi.fn(() => connection.promise) };
        window.activeTextEditor = {
            document: { languageId: 'kusto', uri: { scheme: 'file', toString: () => 'file:///q.kql' }, getText: () => 'print 1' },
            setDecorations: vi.fn(),
        };
        const editor = new QueryEditor(
            { subscriptions: [] } as never, server, {} as never, {} as never, connections as never, {} as never, {} as never);

        const running = editor.runQuery(0, 0, 0, 7);
        await vi.waitFor(() => expect(connections.getDocumentConnection).toHaveBeenCalled());
        await editor.cancelQuery();
        connection.resolve({ cluster: 'c', database: 'd' });
        await running;

        expect(server.cancelQuery).toHaveBeenCalledTimes(1);
        expect(server.runQuery).not.toHaveBeenCalled();
        expect(window.setStatusBarMessage).toHaveBeenCalledWith(expect.stringContaining('cancelled'), expect.any(Number));
    });
});
