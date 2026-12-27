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
/// the files from the current output instead of comparing. Cases that return the same output share one
/// file; in update mode they must all produce the same output, so none of them silently wins.
/// </summary>
internal static class Golden
{
    private static readonly Dictionary<string, (string Text, string Writer)> Updated = [];

    public static void Verify(string name, JToken? actual,
        [CallerMemberName] string caller = "", [CallerFilePath] string callerPath = "")
    {
        var path = Path.Combine(Path.GetDirectoryName(callerPath)!, "Golden", name + ".jsonl");
        var actualText = Render(actual);

        if (Environment.GetEnvironmentVariable("KUSTO_UPDATE_GOLDEN") == "1")
        {
            var conflict = RecordUpdate(path, actualText, caller, out var write);
            if (conflict != null)
            {
                Assert.Fail(conflict);
            }
            if (write)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.WriteAllText(path, actualText, new UTF8Encoding(false));
            }
            return;
        }

        Assert.IsTrue(File.Exists(path), $"Golden file missing: {path}. Run with KUSTO_UPDATE_GOLDEN=1 to create it.");
        var difference = Difference(name, File.ReadAllText(path).Replace("\r\n", "\n"), actualText);
        if (difference != null)
        {
            Assert.Fail(difference);
        }
    }

    /// <summary>
    /// Verifies published LSP diagnostics. Kusto.Language builds some messages with
    /// <see cref="Environment.NewLine"/> (KS500), so only the message newlines are normalized, keeping one
    /// golden for every platform.
    /// </summary>
    public static void VerifyDiagnostics(string name, JToken? diagnostics,
        [CallerMemberName] string caller = "", [CallerFilePath] string callerPath = "") =>
        Verify(name, NormalizeMessageNewlines(diagnostics), caller, callerPath);

    internal static JToken? NormalizeMessageNewlines(JToken? diagnostics)
    {
        if (diagnostics is not JArray array)
        {
            return diagnostics;
        }

        var copy = (JArray)array.DeepClone();
        foreach (var diagnostic in copy.OfType<JObject>())
        {
            if (diagnostic["message"] is JValue { Type: JTokenType.String } message)
            {
                message.Value = ((string)message.Value!).Replace("\r\n", "\n");
            }
        }
        return copy;
    }

    /// <summary>
    /// Records an update-mode write and returns why it conflicts with an earlier one in this run, if it does.
    /// Only the first writer of a file writes it.
    /// </summary>
    internal static string? RecordUpdate(string path, string text, string writer, out bool write)
    {
        lock (Updated)
        {
            if (Updated.TryGetValue(path, out var first))
            {
                write = false;
                return first.Text == text
                    ? null
                    : $"{first.Writer} and {writer} share {Path.GetFileName(path)} but returned different output; give one of them its own golden.";
            }

            Updated[path] = (text, writer);
            write = true;
            return null;
        }
    }

    internal static string? Difference(string name, string expectedText, string actualText)
    {
        if (expectedText == actualText)
        {
            return null;
        }

        var expectedLines = expectedText.Split('\n');
        var actualLines = actualText.Split('\n');
        var firstDiff = Enumerable.Range(0, Math.Max(expectedLines.Length, actualLines.Length))
            .First(i => i >= expectedLines.Length || i >= actualLines.Length || expectedLines[i] != actualLines[i]);
        return
            $"Output differs from {name}.jsonl at line {firstDiff + 1} " +
            $"(expected {expectedLines.Length} lines, actual {actualLines.Length}).\n" +
            $"expected: {(firstDiff < expectedLines.Length ? expectedLines[firstDiff] : "<end>")}\n" +
            $"actual:   {(firstDiff < actualLines.Length ? actualLines[firstDiff] : "<end>")}";
    }

    internal static string Render(JToken? token)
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