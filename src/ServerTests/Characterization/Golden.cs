// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using System.Runtime.CompilerServices;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Tests.Characterization;

/// <summary>
/// Compares handler output with a checked-in golden file. Each top-level array element is written as one
/// compact JSON line so diffs show exactly which item changed. Set <c>KUSTO_UPDATE_GOLDEN=1</c> to rewrite
/// the files from the current output instead of comparing.
/// </summary>
internal static class Golden
{
    public static void Verify(string name, JToken? actual, [CallerFilePath] string callerPath = "")
    {
        var path = Path.Combine(Path.GetDirectoryName(callerPath)!, "Golden", name + ".jsonl");
        var actualText = Render(actual);
        var update = Environment.GetEnvironmentVariable("KUSTO_UPDATE_GOLDEN") == "1";

        if (update)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, actualText, new UTF8Encoding(false));
            return;
        }

        Assert.IsTrue(File.Exists(path), $"Golden file missing: {path}. Run with KUSTO_UPDATE_GOLDEN=1 to create it.");
        var expectedText = File.ReadAllText(path).Replace("\r\n", "\n");

        if (expectedText != actualText)
        {
            var expectedLines = expectedText.Split('\n');
            var actualLines = actualText.Split('\n');
            var firstDiff = Enumerable.Range(0, Math.Max(expectedLines.Length, actualLines.Length))
                .First(i => i >= expectedLines.Length || i >= actualLines.Length || expectedLines[i] != actualLines[i]);
            Assert.Fail(
                $"Output differs from {name}.jsonl at line {firstDiff + 1} " +
                $"(expected {expectedLines.Length} lines, actual {actualLines.Length}).\n" +
                $"expected: {(firstDiff < expectedLines.Length ? expectedLines[firstDiff] : "<end>")}\n" +
                $"actual:   {(firstDiff < actualLines.Length ? actualLines[firstDiff] : "<end>")}");
        }
    }

    private static string Render(JToken? token)
    {
        var sb = new StringBuilder();
        if (token is JArray array && array.Count > 0)
        {
            foreach (var item in array)
            {
                sb.Append(item.ToString(Formatting.None)).Append('\n');
            }
        }
        else
        {
            sb.Append(token?.ToString(Formatting.None) ?? "null").Append('\n');
        }
        return sb.ToString();
    }
}
