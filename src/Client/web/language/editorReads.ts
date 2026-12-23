// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import * as vscode from 'vscode';
import type { ClassifiedRange, OutlineRange, QuickInfoResult } from '@kusto/language-service-wasm/protocol';

// Match Server.GetSemanticTokenKind. Leave lexical coloring to the TextMate grammar.
const tokenTypes = new Map<string, string>([
    ['Type', 'type'], ['Column', 'property'], ['Table', 'class'], ['Database', 'namespace'],
    ['Function', 'function'], ['Parameter', 'parameter'], ['Variable', 'variable'],
    ['QueryParameter', 'parameter'], ['MaterializedView', 'class'], ['SchemaMember', 'property'],
    ['SignatureParameter', 'parameter'],
]);

export const legend = new vscode.SemanticTokensLegend([...new Set(tokenTypes.values())]);

// Server.ToMarkdownGlyph; the Web protocol provides item text, not classified parts.
const glyphs = new Map<string, string>([
    ['BuiltInFunction', 'ƒ'], ['LocalFunction', 'ƒ'], ['DatabaseFunction', 'ƒ'],
    ['Column', '🔤'], ['Cluster', '🏢'], ['Command', '💻'], ['Database', '🗄️'],
    ['Graph', '📊'], ['Literal', '🔢'], ['Operator', '➗'], ['Option', '⚙️'],
    ['Parameter', '🎯'], ['Pattern', '📐'], ['Scalar', '🔢'], ['Table', '📋'],
    ['Type', '🏷️'], ['Variable', '🔣'],
]);

export function semanticTokens(document: vscode.TextDocument, items: ClassifiedRange[], start: number, end: number) {
    const builder = new vscode.SemanticTokensBuilder(legend);
    for (const item of items) {
        const type = tokenTypes.get(item.kind);
        if (!type) continue;
        if (!Number.isInteger(item.start) || !Number.isInteger(item.end)
            || item.start < start || item.end > end || item.end < item.start) {
            throw new Error('Invalid classification range from the Kusto worker.');
        }
        const first = document.positionAt(item.start);
        const last = document.positionAt(item.end);
        // VS Code tokens must be single-line. Do not include either code unit of CRLF.
        for (let line = first.line; line <= last.line; line++) {
            const from = line === first.line ? first.character : 0;
            const to = line === last.line ? last.character : document.lineAt(line).text.length;
            if (to > from) builder.push(new vscode.Range(line, from, line, to), type);
        }
    }
    return builder.build();
}

export function hover(info: QuickInfoResult): vscode.Hover | undefined {
    // Diagnostics are already contributed by the marker collection, as on desktop.
    const contents = info.items
        .filter(item => item.text && !['Error', 'Warning', 'Suggestion'].includes(item.kind))
        .map(item => {
            const glyph = glyphs.get(item.kind);
            return new vscode.MarkdownString().appendText(glyph ? `${glyph} ${item.text}` : item.text);
        });
    return contents.length ? new vscode.Hover(contents) : undefined;
}

export function foldingRanges(document: vscode.TextDocument, items: OutlineRange[]): vscode.FoldingRange[] {
    const ranges: vscode.FoldingRange[] = [];
    const length = document.offsetAt(document.lineAt(document.lineCount - 1).range.end);
    for (const item of items) {
        if (!Number.isInteger(item.start) || !Number.isInteger(item.end)
            || item.start < 0 || item.end > length || item.end < item.start) {
            throw new Error('Invalid outline range from the Kusto worker.');
        }
        if (item.end === item.start) continue;
        const start = document.positionAt(item.start).line;
        // Worker offsets are half-open; FoldingRange ends on an inclusive line.
        const end = document.positionAt(item.end - 1).line;
        if (end > start) ranges.push(new vscode.FoldingRange(start, end, vscode.FoldingRangeKind.Region));
    }
    return ranges;
}
