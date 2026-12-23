// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using Kusto.Language;
using Kusto.Language.Symbols;
using Newtonsoft.Json.Linq;

namespace Tests.Characterization;

/// <summary>
/// The engine fixture shared with the other hosts: one database holding only
/// <c>StormEvents(State:string, DamageProperty:long)</c>. The assertions are the predeclared cross-host
/// invariants; the goldens record everything else the desktop host returns.
/// </summary>
[TestClass]
public sealed class CommonFixtureTests
{
    private const string Uri = "file:///c:/test/common.kql";

    private static GlobalState CreateGlobals()
    {
        var db = new DatabaseSymbol(LspTestHost.DatabaseName,
            new TableSymbol("StormEvents", "(State:string, DamageProperty:long)"));
        var cluster = new ClusterSymbol(LspTestHost.ClusterName, db);
        return GlobalState.Default.WithClusterList(cluster).WithCluster(cluster).WithDatabase(db);
    }

    [TestMethod]
    public async Task Sta_OffersState()
    {
        const string text = "StormEvents | where Sta == \"TX\"";
        await using var host = LspTestHost.Start(CreateGlobals());
        await host.OpenAsync(Uri, text);

        var result = await host.CompleteAsync(Uri, 0, 23);

        Assert.AreEqual(0, host.ErrorLogs.Count, string.Join("\n", host.ErrorLogs));
        var state = ((JArray)result!).SingleOrDefault(i => (string?)i["label"] == "State");
        Assert.IsNotNull(state, "Sta does not offer the State column.");
        Golden.Verify("common-sta", result);
    }

    [TestMethod]
    public async Task Stete_FlaggedThenCorrected()
    {
        await using var host = LspTestHost.Start(CreateGlobals());
        await host.OpenAsync(Uri, "StormEvents | where Stete == \"TX\"");

        var error = await host.WaitForDiagnosticsAsync(Uri);
        var diagnostic = ((JArray)error["diagnostics"]!).Single();
        Assert.AreEqual(20, (int)diagnostic["range"]!["start"]!["character"]!);
        Assert.AreEqual(25, (int)diagnostic["range"]!["end"]!["character"]!);
        Golden.VerifyDiagnostics("common-stete", error["diagnostics"]);

        var published = host.PublishCount(Uri);
        await host.ChangeAsync(Uri, "StormEvents | where State == \"TX\"", 2);
        var corrected = await host.WaitForDiagnosticsAsync(Uri, published + 1);

        Assert.AreEqual(0, ((JArray)corrected["diagnostics"]!).Count, corrected.ToString());
        Assert.AreEqual(0, host.ErrorLogs.Count, string.Join("\n", host.ErrorLogs));
    }
}
