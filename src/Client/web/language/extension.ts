// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import * as vscode from 'vscode';
import type { CompletionResult, Diagnostic } from '@kusto/language-service-wasm/protocol';
import type { LanguageDocument } from '@kusto/language-service-wasm/service';
import { activate as activateWeb } from '../../extension.web';
import { waitForCaller, WebLanguageManager } from './manager';
import { sameSchema, type WebSchema } from './schema';
import { startWorker } from './worker';

export { deactivate } from '../../extension.web';

const triggers = ['(', '[', '.', ' ', '='];
const kind = vscode.CompletionItemKind;
const kinds: Record<string, vscode.CompletionItemKind> = {
    Column: kind.Property, Parameter: kind.Property, Table: kind.Class,
    Identifier: kind.Variable, Variable: kind.Variable, Example: kind.Constant,
    BuiltInFunction: kind.Function, AggregateFunction: kind.Function,
    LocalFunction: kind.Method, DatabaseFunction: kind.Method,
    ScalarPrefix: kind.Operator, ScalarInfix: kind.Operator, RenderChart: kind.Snippet,
    TabularPrefix: kind.Keyword, TabularSuffix: kind.Keyword, QueryPrefix: kind.Keyword,
    CommandPrefix: kind.Keyword, Keyword: kind.Keyword, ScalarType: kind.Keyword,
    Database: kind.Module, Cluster: kind.Module, MaterialiedView: kind.Class,
    EntityGroup: kind.Class, Graph: kind.Class, StoredQueryResult: kind.Class,
};
const severities: Record<string, vscode.DiagnosticSeverity> = {
    Error: vscode.DiagnosticSeverity.Error, Warning: vscode.DiagnosticSeverity.Warning,
    Suggestion: vscode.DiagnosticSeverity.Hint,
};

function completions(document: vscode.TextDocument, result: CompletionResult): vscode.CompletionItem[] {
    const range = new vscode.Range(document.positionAt(result.editStart), document.positionAt(result.editEnd));
    return result.items.map(item => {
        const suggestion = new vscode.CompletionItem(item.label, kinds[item.kind] ?? kind.Text);
        suggestion.range = range;
        suggestion.sortText = item.sortText;
        suggestion.filterText = item.matchText;
        suggestion.insertText = item.afterText
            ? new vscode.SnippetString().appendText(item.beforeText).appendTabstop(0).appendText(item.afterText)
            : item.beforeText;
        if (triggers.includes(item.beforeText.slice(-1))) {
            suggestion.command = { title: 'Trigger Suggest', command: 'editor.action.triggerSuggest' };
        }
        return suggestion;
    });
}

function diagnostics(document: vscode.TextDocument, items: Diagnostic[]): vscode.Diagnostic[] {
    return items.filter(item => item.severity !== 'Hidden').map(item => {
        const range = new vscode.Range(document.positionAt(item.start), document.positionAt(item.end));
        const diagnostic = new vscode.Diagnostic(range, item.message,
            severities[item.severity] ?? vscode.DiagnosticSeverity.Information);
        diagnostic.code = item.code;
        diagnostic.source = 'Kusto';
        return diagnostic;
    });
}

export async function activate(context: vscode.ExtensionContext) {
    const features = await activateWeb(context);
    const { connectionManager: connections, outputChannel } = features;
    const worker = vscode.Uri.joinPath(context.extensionUri, 'dist', 'web', 'language', 'worker.mjs');
    const manager = new WebLanguageManager(options => startWorker(worker.toString(), options));
    const markers = vscode.languages.createDiagnosticCollection('kusto');
    const timers = new Map<vscode.TextDocument, ReturnType<typeof setTimeout>>();
    let disposed = false;
    const report = (error: unknown) => {
        if (!disposed) outputChannel.appendLine(`Kusto language service: ${String(error)}`);
    };

    function selectedDatabase(cluster: string, database: string) {
        const cached = connections.getDatabaseInfo(cluster, database);
        if (cached?.tables) return cached;
        if (!connections.findServerInfo(cluster)) throw new Error('Select a configured Kusto connection.');
        return connections.getDatabaseSchema(cluster, database);
    }

    function captureSchema(cluster: string | undefined): WebSchema {
        const names = new Set(connections.getConfiguredConnections());
        for (const document of vscode.workspace.textDocuments) {
            if (document.languageId !== 'kusto') continue;
            const name = connections.getSavedDocumentConnection(document.uri.toString())?.cluster;
            if (name) names.add(name);
        }
        return {
            domain: vscode.workspace.getConfiguration('msKustoExplorer').get<string>('defaultDomain', '.kusto.windows.net'),
            serverKind: cluster ? connections.findServerInfo(cluster)?.serverKind : undefined,
            clusters: Array.from(names, name => ({ name, databases: connections.getClusterDatabases(name)?.slice() ?? [] })),
        };
    }

    async function read<T>(document: vscode.TextDocument, query: (doc: LanguageDocument, timeoutMs: number) => Promise<T>,
        publish: (value: T) => void, token?: vscode.CancellationToken): Promise<void> {
        if (disposed || document.isClosed) return;
        const uri = document.uri.toString();
        const version = document.version;
        const connection = connections.getSavedDocumentConnection(uri);
        const { cluster, database } = connection ?? {};
        await waitForCaller(token, async active => {
            const current = () => active() && !disposed && !document.isClosed && document.version === version
                && connections.getSavedDocumentConnection(uri) === connection;
            const info = cluster && database ? await selectedDatabase(cluster, database) : null;
            if (!current()) return;
            if (info === undefined) throw new Error('Failed to load the selected database schema.');
            const schema = captureSchema(cluster);
            const valid = () => current() && (!cluster || !database || connections.getDatabaseInfo(cluster, database) === info);
            const result = await manager.read({
                uri, version, schema, cluster: cluster ?? null, database: info, text: () => document.getText(), current: valid,
            }, query);
            if (result !== undefined && valid() && sameSchema(schema, captureSchema(cluster))) publish(result);
        }).catch(report);
    }

    function schedule(document: vscode.TextDocument) {
        if (document.languageId !== 'kusto') return;
        markers.delete(document.uri);
        clearTimeout(timers.get(document));
        timers.set(document, setTimeout(() => {
            timers.delete(document);
            void read(document, (doc, timeoutMs) => doc.getDiagnostics({ timeoutMs }),
                items => markers.set(document.uri, diagnostics(document, items)));
        }, 250));
    }

    context.subscriptions.push(manager, markers, new vscode.Disposable(() => {
        disposed = true;
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
    }));
    context.subscriptions.push(vscode.languages.registerCompletionItemProvider('kusto', {
        async provideCompletionItems(document, position, token) {
            const offset = document.offsetAt(position);
            let items: vscode.CompletionItem[] | undefined;
            await read(document, (doc, timeoutMs) => doc.getCompletions(offset, { timeoutMs }),
                result => {
                    if (result.uri !== document.uri.toString() || result.version !== document.version) {
                        throw new Error('Worker returned completions for a different document or version.');
                    }
                    items = completions(document, result);
                }, token);
            return items;
        },
    }, ...triggers));
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(schedule),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (event.contentChanges.length) schedule(event.document);
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('msKustoExplorer.defaultDomain')) vscode.workspace.textDocuments.forEach(schedule);
        }),
        vscode.workspace.onDidCloseTextDocument(document => {
            if (document.languageId !== 'kusto') return;
            clearTimeout(timers.get(document));
            timers.delete(document);
            markers.delete(document.uri);
            void manager.close(document.uri.toString()).catch(report);
        }),
        connections.registerOnDocumentConnectionChanged(async uri => {
            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri);
            if (document) {
                manager.resume();
                schedule(document);
            }
        }),
        connections.registerOnServersAndGroupsChanged(() => vscode.workspace.textDocuments.forEach(schedule)),
    );
    vscode.workspace.textDocuments.forEach(schedule);
    return features;
}
