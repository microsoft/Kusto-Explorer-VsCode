// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Tests.Characterization;

/// <summary>
/// Records the diagnostics the server publishes through <c>textDocument/publishDiagnostics</c>, so a change
/// to how they are computed shows up as a reviewable golden-file diff.
/// </summary>
[TestClass]
public sealed class DiagnosticsCharacterizationTests
{
    private const string Uri = "file:///c:/test/diagnostics.kql";

    private static async Task<JToken> PublishedAsync(string text)
    {
        await using var host = LspTestHost.Start();
        await host.OpenAsync(Uri, text);
        var publish = await host.WaitForDiagnosticsAsync(Uri);
        Assert.AreEqual(0, host.ErrorLogs.Count, string.Join("\n", host.ErrorLogs));
        return publish["diagnostics"]!;
    }

    private static async Task VerifyAsync(string goldenName, string text) =>
        Golden.VerifyDiagnostics(goldenName, await PublishedAsync(text));

    [TestMethod]
    public async Task ValidQuery() =>
        Assert.AreEqual("[]", (await PublishedAsync("StormEvents | where State == 'TEXAS' | take 10")).ToString(Formatting.None));

    [TestMethod]
    public Task SyntaxError() =>
        VerifyAsync("diagnostics-syntax-error", "StormEvents | where | take");

    [TestMethod]
    public Task UnknownColumnAndTable() =>
        VerifyAsync("diagnostics-unknown-names", "StormEvents | where NoSuchColumn > 1\n\nNoSuchTable | take 1");

    [TestMethod]
    public Task MultiBlockOffsets() =>
        VerifyAsync("diagnostics-multi-block", "T | take 1\n\nT | where a == 'x'\n\nStormEvents\n| summarize count() by bogus");

    [TestMethod]
    public Task AnalyzerDiagnostics() =>
        VerifyAsync("diagnostics-analyzers", "StormEvents | where State contains 'TEX' | where Comment has 'a'");

    [TestMethod]
    public Task CrlfLineEndings() =>
        VerifyAsync("diagnostics-crlf", "StormEvents\r\n| where Bogus == 1\r\n\r\nT\r\n| project zz");

    [TestMethod]
    public Task CommandBlock() =>
        VerifyAsync("diagnostics-command", ".show tables\n\n.create table X (a:int\n\nT | take 1");

    [TestMethod]
    public Task FunctionCallWrongArgs() =>
        VerifyAsync("diagnostics-function-args", "MyFunc('text')\n\nMyFunc()");

    [TestMethod]
    public async Task EditRepublishes()
    {
        await using var host = LspTestHost.Start();
        await host.OpenAsync(Uri, "StormEvents | take 1");
        var first = await host.WaitForDiagnosticsAsync(Uri);
        Assert.AreEqual(0, ((Newtonsoft.Json.Linq.JArray)first["diagnostics"]!).Count);

        var countBefore = host.PublishCount(Uri);
        await host.ChangeAsync(Uri, "StormEvents | where Bogus > 1", version: 2);
        var second = await host.WaitForDiagnosticsAsync(Uri, countBefore + 1);
        Golden.VerifyDiagnostics("diagnostics-after-edit", second["diagnostics"]);
    }
}
