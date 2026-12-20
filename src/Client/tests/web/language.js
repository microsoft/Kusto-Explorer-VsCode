// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Runs offline in the real web extension host. Only the database metadata is a fixture.
const vscode = require('vscode');

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

async function run() {
    const api = await vscode.extensions.getExtension('ms-kusto.kusto-explorer-vscode').activate();
    const cluster = 'cluster.example';
    for (const [name, column] of [['A', 'State'], ['B', 'Status'], ['Bad', 'Unknown']]) {
        api.connectionManager.setDatabaseInfo(cluster, {
            name, tables: [{ name: 'StormEvents', columns: [{ name: column, type: name === 'Bad' ? 'unknown-type' : 'string' }] }],
        });
    }

    const text = '// \u{1f305}\r\nStormEvents | where Stat';
    const document = await vscode.workspace.openTextDocument({ language: 'kusto', content: text });
    const editor = await vscode.window.showTextDocument(document);
    const uri = document.uri;
    const position = new vscode.Position(1, 23);
    const select = database => api.connectionManager.setDocumentConnection(uri.toString(), cluster, database);
    const complete = async (target = uri) => (await vscode.commands.executeCommand(
        'vscode.executeCompletionItemProvider', target, position)).items;

    await select('A');
    const first = await complete();
    const state = first.find(item => item.label === 'State');
    assert(state && !first.some(item => item.label === 'Status'), 'A must offer State, not Status');
    const range = state.range?.replacing ?? state.range;
    assert(range && document.getText(range) === 'Stat', 'completion must replace the exact UTF-16 span');
    assert(state.kind === vscode.CompletionItemKind.Property && state.insertText === 'State ',
        `column insertion: ${JSON.stringify(state)}`);

    const deadline = Date.now() + 10000;
    while (!vscode.languages.getDiagnostics(uri).some(d => d.code === 'KS142' && document.getText(d.range) === 'Stat')) {
        assert(Date.now() < deadline, 'expected KS142 over Stat');
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    await select('B');
    const second = await complete();
    assert(second.some(item => item.label === 'Status') && !second.some(item => item.label === 'State'),
        'switching databases must rebind unchanged text');
    assert(await editor.edit(builder => builder.replace(range, 'Status')), 'apply edit');
    const next = await complete();
    assert(next.some(item => item.label === 'Status' && document.getText(item.range?.replacing ?? item.range) === 'Status'),
        'editing must update the worker document');
    const other = await vscode.workspace.openTextDocument({ language: 'kusto', content: text });
    await api.connectionManager.setDocumentConnection(other.uri.toString(), cluster, 'A');
    const [a, b] = await Promise.all([complete(other.uri), complete()]);
    assert(a.some(item => item.label === 'State') && !a.some(item => item.label === 'Status')
        && b.some(item => item.label === 'Status') && !b.some(item => item.label === 'State'),
        'concurrent reads must bind to the right database');
    await select('Bad');
    assert(!(await complete()).some(item => ['State', 'Status'].includes(item.label)), 'refusal leaked a prior schema');
    await select('A');
    assert((await complete()).some(item => item.label === 'State'), 'valid selection must recover after refusal');
    console.log('[kusto-web-test] WASM completion, diagnostics, schema switch, edit, concurrent reads and refusal');
}

module.exports = { run };
