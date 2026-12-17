// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using Kusto.Language;
using Kusto.Vscode;
using Newtonsoft.Json.Linq;

namespace Tests.Characterization;

/// <summary>
/// Records what <see cref="SectionedDocument"/> answers where the LSP wire cannot show it: the completion
/// edit range, and the first call on a fresh document made with an already-cancelled token.
/// </summary>
[TestClass]
public sealed class DocumentCharacterizationTests
{
    private static readonly Uri Id = new("file:///c:/test/document.kql");

    [TestMethod]
    public void CompletionEditRange_IsAbsoluteInALaterBlock()
    {
        var document = new SectionedDocument(Id, "print 1\r\n\r\nprint row_id()", LspTestHost.CreateGlobals());

        var info = document.GetCompletionItems("print 1\r\n\r\nprint row_i".Length, trigger: null);

        Assert.IsTrue(info.Items.Count > 0);
        Assert.AreEqual("print 1\r\n\r\nprint ".Length, info.EditStart);
        Assert.AreEqual("row_id".Length, info.EditLength);
    }

    [TestMethod]
    public void CancelledFirstCall_ThenUncancelledRetry()
    {
        const string oneBlock = "StormEvents | join (StormEvents) on State | where Stete == 1 | ";
        var texts = new[] { oneBlock, oneBlock + "\n\nT | where " };
        var globals = LspTestHost.CreateGlobals();

        var results = new JArray();
        foreach (var text in texts)
        {
            foreach (var feature in new[] { "completion", "diagnostics", "analyzerDiagnostics" })
            {
                string Answer(SectionedDocument document, CancellationToken cancellationToken) => feature switch
                {
                    "completion" => string.Join("\n", document.GetCompletionItems(text.Length, null, null, cancellationToken).Items
                        .Select(i => $"{i.Kind} {i.DisplayText}")),
                    "diagnostics" => Render(document.GetDiagnostics(true, cancellationToken)),
                    _ => Render(document.GetAnalyzerDiagnostics(true, cancellationToken)),
                };

                var document = new SectionedDocument(Id, text, globals);
                string cancelled;
                try
                {
                    var answer = Answer(document, new CancellationToken(true));
                    cancelled = answer.Length == 0 ? "returned nothing" : "returned something";
                }
                catch (OperationCanceledException)
                {
                    cancelled = "threw";
                }

                var fresh = Answer(new SectionedDocument(Id, text, globals), CancellationToken.None);
                Assert.AreNotEqual(0, fresh.Length, $"{feature} has nothing to compare for: {text}");

                results.Add(new JObject
                {
                    ["blocks"] = text == oneBlock ? 1 : 2,
                    ["feature"] = feature,
                    ["cancelled"] = cancelled,
                    ["retryMatchesFreshDocument"] = Answer(document, CancellationToken.None) == fresh,
                });
            }
        }

        Golden.Verify("document-cancelled-first-call", results);
    }

    private static string Render(IReadOnlyList<Diagnostic> diagnostics) =>
        string.Join("\n", diagnostics.Select(d => $"{d.Code} {d.Severity} {d.Start} {d.Length} {d.Message}"));
}
