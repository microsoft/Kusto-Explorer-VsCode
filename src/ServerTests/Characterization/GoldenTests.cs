// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using Newtonsoft.Json.Linq;

namespace Tests.Characterization;

[TestClass]
public sealed class GoldenTests
{
    private static JArray Diagnostic(string message) =>
        new(new JObject { ["code"] = "KS500", ["message"] = message });

    private static string Rendered(JArray diagnostics) => Golden.Render(Golden.NormalizeMessageNewlines(diagnostics));

    [TestMethod]
    public void MessageNewlines_CrlfMatchesLf()
    {
        var expected = Rendered(Diagnostic("first.\nsecond."));

        Assert.IsNull(Golden.Difference("x", expected, Rendered(Diagnostic("first.\r\nsecond."))));
    }

    [TestMethod]
    public void MessageNewlines_ChangedTextStillDiffers()
    {
        var expected = Rendered(Diagnostic("first.\nsecond."));

        Assert.IsNotNull(Golden.Difference("x", expected, Rendered(Diagnostic("first.\r\nthird."))));
        Assert.IsNotNull(Golden.Difference("x", expected, Rendered(Diagnostic("first. second."))));
    }

    [TestMethod]
    public void MessageNewlines_OnlyMessagesChange_AndTheInputIsKept()
    {
        var input = new JArray(new JObject { ["code"] = "a\r\nb", ["message"] = "m\r\nn" });

        var normalized = Golden.NormalizeMessageNewlines(input)!;

        Assert.AreEqual("a\r\nb", (string?)normalized[0]!["code"]);
        Assert.AreEqual("m\nn", (string?)normalized[0]!["message"]);
        Assert.AreEqual("m\r\nn", (string?)input[0]!["message"]);
    }

    [TestMethod]
    public void SharedGoldenUpdate_FailsWhenCasesDisagree()
    {
        var path = Path.Combine(Path.GetTempPath(), $"golden-{Guid.NewGuid():N}.jsonl");

        Assert.IsNull(Golden.RecordUpdate(path, "a\n", "First", out var firstWrites));
        Assert.IsNull(Golden.RecordUpdate(path, "a\n", "Second", out var secondWrites));
        var conflict = Golden.RecordUpdate(path, "b\n", "Third", out var thirdWrites);

        Assert.IsTrue(firstWrites);
        Assert.IsFalse(secondWrites);
        Assert.IsFalse(thirdWrites);
        Assert.IsNotNull(conflict);
        Assert.IsTrue(conflict.Contains("First and Third"), conflict);
    }
}