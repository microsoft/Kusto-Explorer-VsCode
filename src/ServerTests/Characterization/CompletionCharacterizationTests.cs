// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using LSP = Microsoft.VisualStudio.LanguageServer.Protocol;

namespace Tests.Characterization;

/// <summary>
/// Records what the <c>textDocument/completion</c> handler returns, item by item and in order, so a change
/// to how completion is computed shows up as a reviewable golden-file diff. A <c>§</c> in the text marks
/// the caret (<c>|</c> is KQL's pipe).
/// </summary>
[TestClass]
public sealed class CompletionCharacterizationTests
{
    private const string Uri = "file:///c:/test/completion.kql";

    private static async Task<JToken?> CompleteAtMarkerAsync(string textWithMarker, string? trigger = null)
    {
        var (text, line, character) = Caret.Parse(textWithMarker);
        await using var host = LspTestHost.Start();
        await host.OpenAsync(Uri, text);
        var result = await host.CompleteAsync(Uri, line, character, trigger);
        Assert.AreEqual(0, host.ErrorLogs.Count, string.Join("\n", host.ErrorLogs));
        return result;
    }

    [TestMethod]
    public async Task EmptyDocument() =>
        Golden.Verify("completion-empty", await CompleteAtMarkerAsync("§"));

    [TestMethod]
    public async Task AfterPipe_SpaceTrigger() =>
        Golden.Verify("completion-after-pipe-space", await CompleteAtMarkerAsync("StormEvents | §", " "));

    [TestMethod]
    public async Task WhereColumns_Invoked() =>
        Golden.Verify("completion-where-columns", await CompleteAtMarkerAsync("StormEvents | where §"));

    [TestMethod]
    public async Task MidIdentifier() =>
        Golden.Verify("completion-where-columns", await CompleteAtMarkerAsync("StormEvents | where Sta§"));

    [TestMethod]
    public async Task AfterComma() =>
        Golden.Verify("completion-scalar-expression", await CompleteAtMarkerAsync("StormEvents | project State, §"));

    [TestMethod]
    public async Task SpaceTrigger_Rejected() =>
        Golden.Verify("completion-space-rejected", await CompleteAtMarkerAsync("StormEvents | where State == \"x\" §", " "));

    [TestMethod]
    public async Task SpaceTrigger_BeforeText_LastLine() =>
        Golden.Verify("completion-scalar-expression", await CompleteAtMarkerAsync("StormEvents | where §State == \"x\"", " "));

    [TestMethod]
    public async Task SpaceTrigger_BeforeText_Rejected() =>
        Assert.AreEqual("[]", (await CompleteAtMarkerAsync("StormEvents | where §State == \"x\"\n| take 1", " "))?.ToString(Formatting.None));

    [TestMethod]
    public async Task SpaceTrigger_AfterCommaBeforeCloseParen() =>
        Golden.Verify("completion-scalar-expression", await CompleteAtMarkerAsync("StormEvents | summarize count() by bin(StartTime, §)\n| take 1", " "));

    [TestMethod]
    public async Task SpaceTrigger_AfterCommaBeforeText_Rejected() =>
        Assert.AreEqual("[]", (await CompleteAtMarkerAsync("StormEvents | summarize count() by bin(StartTime, §StartTime)\n| take 1", " "))?.ToString(Formatting.None));

    [TestMethod]
    public async Task EqualsTrigger() =>
        Assert.AreEqual("[]", (await CompleteAtMarkerAsync("StormEvents | extend x =§", "="))?.ToString(Formatting.None));

    [TestMethod]
    public async Task EqualsTrigger_AfterIdentifierBeforePipe() =>
        Golden.Verify("completion-scalar-expression", await CompleteAtMarkerAsync("StormEvents | extend x=§ | take 1", "="));

    [TestMethod]
    public async Task DotTrigger_DatabaseMembers() =>
        Golden.Verify("completion-dot-trigger-database", await CompleteAtMarkerAsync("database('Samples').§", "."));

    [TestMethod]
    public async Task DotTrigger() =>
        Assert.AreEqual("[]", (await CompleteAtMarkerAsync("T | extend y = d.§", "."))?.ToString(Formatting.None));

    [TestMethod]
    public async Task OpenParenTrigger() =>
        Golden.Verify("completion-scalar-expression", await CompleteAtMarkerAsync("StormEvents | summarize count() by bin(§", "("));

    [TestMethod]
    public async Task SecondBlock() =>
        Golden.Verify("completion-second-block", await CompleteAtMarkerAsync("StormEvents | take 1\n\nT | where §"));

    [TestMethod]
    public async Task SummarizeAggregates() =>
        Golden.Verify("completion-summarize", await CompleteAtMarkerAsync("StormEvents | summarize §"));

    [TestMethod]
    public async Task CrlfSecondLine() =>
        Golden.Verify("completion-where-columns", await CompleteAtMarkerAsync("StormEvents\r\n| where §"));

    [TestMethod]
    public async Task UnknownDocument_ReturnsNull()
    {
        await using var host = LspTestHost.Start();
        var result = await host.CompleteAsync("file:///c:/test/never-opened.kql", 0, 0);
        Assert.IsTrue(result == null || result.Type == JTokenType.Null, $"expected null, got {result}");
    }

    [TestMethod]
    public async Task PositionPastEnd()
    {
        // The handler maps an unmappable LSP position to offset 0 today; record whatever that yields.
        await using var host = LspTestHost.Start();
        await host.OpenAsync(Uri, "StormEvents | where ");
        var result = await host.CompleteAsync(Uri, 5, 0);
        Golden.Verify("completion-position-past-end", result);
    }

    [TestMethod]
    public async Task ColumnPastEndOfExistingLine_ReturnsEmpty()
    {
        // The line exists, so the column maps to an offset past the end of the text instead of to 0.
        await using var host = LspTestHost.Start();
        await host.OpenAsync(Uri, "StormEvents | where ");
        var result = await host.CompleteAsync(Uri, 0, 21);
        Assert.AreEqual("[]", result?.ToString(Formatting.None));
        Assert.AreEqual(0, host.ErrorLogs.Count, string.Join("\n", host.ErrorLogs));
    }

    [TestMethod]
    public async Task CancelledRequest_OnAnUnboundBlock_ReturnsEmpty_AndTheNextRequestCompletes()
    {
        await using var host = LspTestHost.Start(computeDiagnostics: false);
        await host.OpenAsync(Uri, "StormEvents | where ");
        var @params = new LSP.CompletionParams
        {
            TextDocument = new LSP.TextDocumentIdentifier { Uri = new System.Uri(Uri) },
            Position = new LSP.Position(0, 20),
        };

        var cancelled = await host.WithinTimeout(() => host.Server.OnTextDocumentCompletionAsync(@params, new CancellationToken(true)), "the cancelled completion");
        Assert.IsTrue(cancelled?.Value is LSP.CompletionItem[] { Length: 0 }, $"expected an empty array, got {cancelled?.Value ?? "null"}");

        var next = await host.CompleteAsync(Uri, 0, 20);
        Assert.IsTrue(next is JArray { Count: > 0 } items && items.Any(i => (string?)i["label"] == "State"), $"got {next}");
        Assert.AreEqual(0, host.ErrorLogs.Count, string.Join("\n", host.ErrorLogs));
    }
}

internal static class Caret
{
    public static (string Text, int Line, int Character) Parse(string textWithMarker)
    {
        var offset = textWithMarker.IndexOf('§');
        var text = textWithMarker.Remove(offset, 1);

        var line = 0;
        var lineStart = 0;
        for (var i = 0; i < offset; i++)
        {
            if (text[i] == '\n')
            {
                line++;
                lineStart = i + 1;
            }
        }
        return (text, line, offset - lineStart);
    }
}
