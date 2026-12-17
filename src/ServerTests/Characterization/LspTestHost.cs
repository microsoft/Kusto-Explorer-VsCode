// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

using System.Collections.Concurrent;
using System.Collections.Immutable;
using Kusto.Language;
using Kusto.Language.Symbols;
using Kusto.Vscode;
using Nerdbank.Streams;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using StreamJsonRpc;

namespace Tests.Characterization;

/// <summary>
/// Runs a real <see cref="Server"/> over an in-memory JSON-RPC pipe and talks to it as the VS Code client
/// does, so tests observe exactly what the handlers put on the wire.
/// </summary>
internal sealed class LspTestHost : IAsyncDisposable
{
    public const string ClusterName = "help.kusto.windows.net";
    public const string DatabaseName = "Samples";

    private readonly Server _server;
    private readonly JsonRpc _client;
    private readonly ClientTarget _target;
    private readonly Task _serverRun;

    public DocumentManager Documents { get; }

    /// <summary>The server itself, for handler calls the wire cannot make deterministic, such as an already-cancelled token.</summary>
    public Server Server => _server;

    private LspTestHost(GlobalState globals, bool computeDiagnostics)
    {
        var (serverStream, clientStream) = FullDuplexStream.CreatePair();

        var symbolManager = new FixedSymbolManager(globals);
        Documents = new DocumentManager(symbolManager);
        // Without diagnostics nothing binds an opened document before the test's first request does.
        var diagnostics = new DiagnosticsManager(computeDiagnostics ? Documents : new DocumentManager(symbolManager));

        // Managers these handlers never reach are null on purpose: a test that wanders into them fails loudly.
        _server = new Server(
            serverStream, serverStream, [],
            optionsManager: null!,
            connectionManager: null!,
            schemaManager: null!,
            symbolManager: symbolManager,
            documentManager: Documents,
            diagnosticsManager: diagnostics,
            queryManager: null!,
            entityManager: null!);
        _serverRun = _server.Run();

        var formatter = new JsonMessageFormatter();
        formatter.JsonSerializer.NullValueHandling = NullValueHandling.Ignore;
        _client = new JsonRpc(new HeaderDelimitedMessageHandler(clientStream, clientStream, formatter));
        _target = new ClientTarget();
        _client.AddLocalRpcTarget(_target, new JsonRpcTargetOptions { UseSingleObjectParameterDeserialization = true });
        _client.StartListening();
    }

    public static LspTestHost Start(GlobalState? globals = null, bool computeDiagnostics = true) =>
        new(globals ?? CreateGlobals(), computeDiagnostics);

    /// <summary>
    /// One cluster and database with a few tables and a function: enough to exercise columns, tables,
    /// functions and cross-entity completion.
    /// </summary>
    public static GlobalState CreateGlobals()
    {
        var db = new DatabaseSymbol(DatabaseName,
            new TableSymbol("StormEvents", "(StartTime:datetime, State:string, EventType:string, DamageProperty:long, Comment:string)"),
            new TableSymbol("T", "(a:long, b:string, ts:datetime, d:dynamic)"),
            new FunctionSymbol("MyFunc", "(x:long)", "{ T | where a > x }"));
        var cluster = new ClusterSymbol(ClusterName, db);
        return GlobalState.Default.WithClusterList(cluster).WithCluster(cluster).WithDatabase(db);
    }

    /// <summary>Errors the server logged through <c>window/logMessage</c>; handlers swallow exceptions into these.</summary>
    public IReadOnlyList<string> ErrorLogs => _target.ErrorLogs.ToArray();

    public async Task OpenAsync(string uri, string text, int version = 1, bool connect = true)
    {
        var id = new Uri(uri);
        if (connect)
        {
            await Documents.UpdateConnectionAsync(id, ClusterName, DatabaseName, ServerKinds.Engine);
        }

        var ready = _target.WaitForDocumentReady(id);
        await _client.NotifyWithParameterObjectAsync("textDocument/didOpen", new
        {
            textDocument = new { uri, languageId = "kql", version, text }
        });
        await ready.WaitAsync(TimeSpan.FromSeconds(10));
    }

    public Task ChangeAsync(string uri, string text, int version)
    {
        return _client.NotifyWithParameterObjectAsync("textDocument/didChange", new
        {
            textDocument = new { uri, version },
            contentChanges = new[] { new { text } }
        });
    }

    public Task<JToken?> CompleteAsync(string uri, int line, int character, string? triggerCharacter = null)
    {
        object context = triggerCharacter == null
            ? new { triggerKind = 1 }
            : new { triggerKind = 2, triggerCharacter };

        return _client.InvokeWithParameterObjectAsync<JToken?>("textDocument/completion", new
        {
            textDocument = new { uri },
            position = new { line, character },
            context
        });
    }

    /// <summary>
    /// Waits until at least <paramref name="minimumCount"/> diagnostics publishes for <paramref name="uri"/>
    /// have arrived and none has followed for 400 ms, and returns the last one. A single edit can publish
    /// more than once. Publishes carry no document version, and a superseded run that is already past its
    /// last cancellation check can still publish later, so the result is the latest publish seen, not
    /// proof that it describes the newest text. Callers that need that compare its content with what only
    /// the newest text produces.
    /// </summary>
    public async Task<JToken> WaitForDiagnosticsAsync(string uri, int minimumCount = 1)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(15);
        var quietPeriod = TimeSpan.FromMilliseconds(400);

        while (DateTime.UtcNow < deadline)
        {
            var count = _target.PublishCount(uri);
            if (count >= minimumCount)
            {
                await Task.Delay(quietPeriod);
                if (_target.PublishCount(uri) == count)
                {
                    return _target.LastPublish(uri)!;
                }
                continue;
            }
            await Task.Delay(25);
        }

        throw new TimeoutException($"No diagnostics published for {uri}");
    }

    public int PublishCount(string uri) => _target.PublishCount(uri);

    public async ValueTask DisposeAsync()
    {
        _client.Dispose();
        _server.Stop();
        try { await _serverRun.WaitAsync(TimeSpan.FromSeconds(5)); } catch { }
    }

    private sealed class ClientTarget
    {
        private readonly ConcurrentDictionary<string, ImmutableList<JToken>> _publishes = new();
        private readonly ConcurrentDictionary<Uri, TaskCompletionSource> _ready = new();
        public readonly ConcurrentQueue<string> ErrorLogs = new();

        public Task WaitForDocumentReady(Uri id) => GetReady(id).Task;

        private TaskCompletionSource GetReady(Uri id) =>
            _ready.GetOrAdd(id, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));

        public int PublishCount(string uri) => _publishes.TryGetValue(Normalize(uri), out var list) ? list.Count : 0;

        public JToken? LastPublish(string uri) => _publishes.TryGetValue(Normalize(uri), out var list) ? list[^1] : null;

        private static string Normalize(string uri) => new Uri(uri).AbsoluteUri;

        [JsonRpcMethod("textDocument/publishDiagnostics", UseSingleObjectParameterDeserialization = true)]
        public void PublishDiagnostics(JToken args)
        {
            var uri = Normalize((string)args["uri"]!);
            _publishes.AddOrUpdate(uri, _ => [args], (_, list) => list.Add(args));
        }

        [JsonRpcMethod("kusto/documentReady", UseSingleObjectParameterDeserialization = true)]
        public void DocumentReady(JToken args)
        {
            GetReady(new Uri((string)args["uri"]!)).TrySetResult();
        }

        [JsonRpcMethod("window/logMessage", UseSingleObjectParameterDeserialization = true)]
        public void LogMessage(JToken args)
        {
            if ((int?)args["type"] == 1)
            {
                ErrorLogs.Enqueue((string?)args["message"] ?? "");
            }
        }
    }

    private sealed class FixedSymbolManager : ISymbolManager
    {
        public FixedSymbolManager(GlobalState globals) { Globals = globals; }
        public GlobalState Globals { get; }
#pragma warning disable CS0067
        public event EventHandler<GlobalState>? GlobalsChanged;
#pragma warning restore CS0067
        public Task EnsureClustersAsync(ImmutableList<string> clusterNames, string? contextCluster, CancellationToken cancellationToken) => Task.CompletedTask;
        public Task EnsureDatabaseAsync(string clusterName, string databaseName, string? contextCluster, CancellationToken cancellationToken) => Task.CompletedTask;
        public Task RefreshAsync(string clusterName, string? databaseName, CancellationToken cancellationToken) => Task.CompletedTask;
    }
}
