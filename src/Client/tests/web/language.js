// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Runs offline in the real web extension host. Only the database metadata is a fixture.
const vscode = require('vscode');

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

async function columnsAt(uri, position) {
    const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', uri, position);
    // The command also returns VS Code word suggestions from other open editors.
    return list.items.filter(item => item.kind === vscode.CompletionItemKind.Property);
}

async function run() {
    const api = await vscode.extensions.getExtension('ms-kusto.kusto-explorer-vscode').activate();
    const cluster = 'cluster.example';
    for (const [name, column, type] of [['A', 'State', 'bool'], ['B', 'Status', 'long'], ['Bad', 'Unknown', 'unknown-type']]) {
        api.connectionManager.setDatabaseInfo(cluster, {
            name,
            tables: [{ name: 'StormEvents', columns: [{ name: column, type: 'string' }, { name: 'Shared', type }] }],
            functions: [{ name: 'SavedEvents', parameters: '()', body: `{ StormEvents | project Shared, ${column} }` }],
        });
    }

    const text = '// \u{1f305}\r\nStormEvents | where Stat';
    const document = await vscode.workspace.openTextDocument({ language: 'kusto', content: text });
    const editor = await vscode.window.showTextDocument(document);
    const uri = document.uri;
    const position = new vscode.Position(1, 23);
    const select = database => api.connectionManager.setDocumentConnection(uri.toString(), cluster, database);
    const complete = (target = uri) => columnsAt(target, position);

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
    await checkRichBindings(api, cluster);
    await select('Bad');
    const afterRefusal = (await complete()).filter(item => ['State', 'Status', 'Shared', 'Unknown'].includes(item.label));
    assert(!afterRefusal.length, `refusal exposed columns from a prior or rejected schema: ${JSON.stringify(afterRefusal)}`);
    assert((await complete(other.uri)).some(item => item.label === 'State'), 'refusal poisoned a confirmed database');
    await select('A');
    assert((await complete()).some(item => item.label === 'State'), 'valid selection must recover after refusal');
    await checkEditorReads(api, cluster);
    console.log('[kusto-web-test] WASM completion, diagnostics, semantic tokens, hover, folding and schema isolation');
}

async function tokensAt(document, range) {
    const command = range ? 'vscode.provideDocumentRangeSemanticTokens' : 'vscode.provideDocumentSemanticTokens';
    const args = range ? [document.uri, range] : [document.uri];
    const legend = await vscode.commands.executeCommand(`${command}Legend`, ...args);
    const tokens = await vscode.commands.executeCommand(command, ...args);
    assert(legend && tokens && tokens.data.length % 5 === 0, 'expected a semantic legend and encoded tokens');
    const decoded = [];
    let line = 0;
    let character = 0;
    for (let i = 0; i < tokens.data.length; i += 5) {
        const [delta, column, length, type] = tokens.data.slice(i, i + 4);
        line += delta;
        character = delta ? column : character + column;
        assert(length > 0 && character + length <= document.lineAt(line).text.length, 'invalid UTF-16 token extent');
        const span = new vscode.Range(line, character, line, character + length);
        decoded.push({ line, character, text: document.getText(span), type: legend.tokenTypes[type] });
    }
    return decoded;
}

async function checkEditorReads(api, cluster) {
    const text = '// \u{1f305}\r\nStormEvents\r\n| project Shared, State';
    const doc = await vscode.workspace.openTextDocument({ language: 'kusto', content: text });
    const uri = doc.uri.toString();
    const select = name => api.connectionManager.setDocumentConnection(uri, cluster, name);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const hoverText = async () => {
        const position = doc.positionAt(doc.getText().indexOf('Shared') + 2);
        const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', doc.uri, position);
        return hovers.flatMap(item => item.contents.map(content => content.value)).join('\n');
    };

    await select('A');
    const tokens = await tokensAt(doc);
    assert(tokens.some(t => t.type === 'class' && t.line === 1 && t.character === 0 && t.text === 'StormEvents'),
        'table token must follow the surrogate pair and CRLF');
    assert(tokens.some(t => t.type === 'property' && t.line === 2 && t.character === 10 && t.text === 'Shared'),
        'expected the Shared column at its exact UTF-16 position');
    assert(tokens.some(t => t.type === 'property' && t.text === 'State'), 'State must bind in A');
    assert(!tokens.some(t => t.text === 'project' || t.line === 0), 'lexical coloring belongs to the grammar');
    const clipped = await tokensAt(doc, new vscode.Range(2, 11, 2, 15));
    assert(clipped.length === 1 && clipped[0].text === 'hare' && clipped[0].type === 'property'
        && clipped[0].line === 2 && clipped[0].character === 11, 'range tokens must clip inside a column');
    const left = await hoverText();
    assert(left.includes('Shared') && /\bbool\b/.test(left), `expected a bool column in A: ${left}`);
    const version = doc.version;
    await select('B');
    const right = await hoverText();
    assert(doc.version === version && right.includes('Shared') && /\blong\b/.test(right) && !/\bbool\b/.test(right),
        `unchanged document must hover against B: ${right}`);
    const switched = await tokensAt(doc);
    assert(switched.some(t => t.type === 'property' && t.text === 'Shared')
        && !switched.some(t => t.type === 'property' && t.text === 'State'), 'a switch must invalidate old column tokens');

    assert(await editor.edit(edit => edit.replace(new vscode.Range(2, 18, 2, 23), 'Status')), 'edit the column');
    assert((await tokensAt(doc)).some(t => t.type === 'property' && t.text === 'Status' && t.character === 18),
        'semantic tokens must use the edited version');
    await select('Bad');
    assert(!(await columnsAt(doc.uri, new vscode.Position(2, 12))).some(t => t.label === 'Shared'),
        'the invalid database must refuse semantic reads before the folding check');
    const folds = await vscode.commands.executeCommand('vscode.executeFoldingRangeProvider', doc.uri);
    // Kusto includes the leading comment in this block.
    assert(folds.some(f => f.kind === vscode.FoldingRangeKind.Region && f.start === 0 && f.end === 2),
        `syntax folding must survive a refused schema: ${JSON.stringify(folds)}`);
}

async function checkRichBindings(api, cluster) {
    const text = 'SavedEvents() | where Shared | project MissingMarker';
    const open = async database => {
        const doc = await vscode.workspace.openTextDocument({ language: 'kusto', content: text });
        await api.connectionManager.setDocumentConnection(doc.uri.toString(), cluster, database);
        return doc;
    };
    const a = await open('A');
    const b = await open('B');
    const columns = async doc => {
        const position = doc.positionAt(text.indexOf('MissingMarker'));
        return (await columnsAt(doc.uri, position)).map(item => item.label);
    };
    const [left, right] = await Promise.all([columns(a), columns(b)]);
    assert(left.includes('Shared') && left.includes('State') && !left.includes('Status'), 'SavedEvents in A must return State');
    assert(right.includes('Shared') && right.includes('Status') && !right.includes('State'), 'SavedEvents in B must return Status');

    // A positive marker on each document distinguishes valid `where Shared`
    // from diagnostics that simply have not arrived.
    const errors = doc => vscode.languages.getDiagnostics(doc.uri)
        .filter(d => d.source === 'Kusto' && d.severity === vscode.DiagnosticSeverity.Error);
    const hasMarker = doc => errors(doc).some(d => d.code === 'KS142' && doc.getText(d.range) === 'MissingMarker');
    const deadline = Date.now() + 10000;
    while (!hasMarker(a) || !hasMarker(b)) {
        assert(Date.now() < deadline, 'both SavedEvents diagnostics must include MissingMarker');
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    const shared = a.positionAt(text.indexOf('Shared'));
    assert(!errors(a).some(d => d.range.contains(shared)), 'Shared in A is a boolean predicate');
    assert(errors(b).some(d => d.range.contains(shared) && d.code !== 'KS142'), 'Shared in B is a long, not a predicate');
    await api.connectionManager.setDocumentConnection(a.uri.toString(), cluster, 'B');
    const switched = await columns(a);
    assert(switched.includes('Status') && !switched.includes('State'), 'unchanged SavedEvents must rebind on switch');
}

module.exports = { run };
