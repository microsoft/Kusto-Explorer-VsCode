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

    /// <summary>How long a request, notification or in-process call made through the host may take before the test fails.</summary>
    public static readonly TimeSpan DefaultRequestTimeout = TimeSpan.FromSeconds(10);

    /// <summary>How long <see cref="WaitForDiagnosticsAsync"/> waits after a publish for another one before returning.</summary>
    public static readonly TimeSpan DiagnosticsQuietPeriod = TimeSpan.FromMilliseconds(400);

    private readonly Server? _server;
    private readonly JsonRpc? _silentPeer;
    private readonly JsonRpc _client;
    private readonly ClientTarget _target;
    private readonly Task _serverRun;
    private readonly TimeSpan _requestTimeout;

    public DocumentManager Documents { get; }

    /// <summary>The server itself, for handler calls the wire cannot make deterministic, such as an already-cancelled token.</summary>
    public Server Server => _server ?? throw new InvalidOperationException("This host has no server; it was started with StartUnanswered.");

    private LspTestHost(GlobalState globals, bool computeDiagnostics, bool answer, TimeSpan requestTimeout)
    {
        var (serverStream, clientStream) = FullDuplexStream.CreatePair();
        _requestTimeout = requestTimeout;

        var symbolManager = new FixedSymbolManager(globals);
        Documents = new DocumentManager(symbolManager);
        // Without diagnostics nothing binds an opened document before the test's first request does.
        var diagnostics = new DiagnosticsManager(computeDiagnostics ? Documents : new DocumentManager(symbolManager));

        if (answer)
        {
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
        }
        else
        {
            _silentPeer = new JsonRpc(new HeaderDelimitedMessageHandler(serverStream, serverStream, new JsonMessageFormatter()));
            _silentPeer.AddLocalRpcTarget(new SilentTarget(this), new JsonRpcTargetOptions { UseSingleObjectParameterDeserialization = true });
            _silentPeer.StartListening();
            _serverRun = Task.CompletedTask;
        }

        var formatter = new JsonMessageFormatter();
        formatter.JsonSerializer.NullValueHandling = NullValueHandling.Ignore;
        _client = new JsonRpc(new HeaderDelimitedMessageHandler(clientStream, clientStream, formatter));
        _target = new ClientTarget();
        _client.AddLocalRpcTarget(_target, new JsonRpcTargetOptions { UseSingleObjectParameterDeserialization = true });
        _client.StartListening();
    }

    public static LspTestHost Start(GlobalState? globals = null, bool computeDiagnostics = true) =>
        new(globals ?? CreateGlobals(), computeDiagnostics, answer: true, DefaultRequestTimeout);

    /// <summary>
    /// A host whose peer receives every request and never answers, so a test can check that a request
    /// made through the host fails on its own instead of waiting until the host is disposed.
    /// </summary>
    public static LspTestHost StartUnanswered(TimeSpan requestTimeout) =>
        new(CreateGlobals(), computeDiagnostics: false, answer: false, requestTimeout);

    /// <summary>Requests the unanswered peer has received.</summary>
    public int UnansweredRequests => Volatile.Read(ref _unansweredRequests);
    private int _unansweredRequests;

    /// <summary>
    /// Waits for <paramref name="task"/> for at most the host's request timeout, and names <paramref name="what"/>
    /// in the <see cref="TimeoutException"/> otherwise, so a call that never completes fails the test instead of hanging it.
    /// The timer starts only once the task exists, so work the call does synchronously before returning it is not
    /// covered; pass in-process calls as a delegate instead.
    /// </summary>
    public async Task<T> WithinTimeout<T>(Task<T> task, string what)
    {
        await WithinTimeout((Task)task, what);
        return await task;
    }

    /// <summary>
    /// Runs <paramref name="call"/> on the thread pool and waits as <see cref="WithinTimeout{T}(Task{T}, string)"/> does,
    /// so a call that stalls synchronously also fails within the timeout. The stalled call keeps its thread.
    /// </summary>
    public Task<T> WithinTimeout<T>(Func<Task<T>> call, string what) => WithinTimeout(Task.Run(call), what);

    public Task WithinTimeout(Func<Task> call, string what) => WithinTimeout(Task.Run(call), what);

    public async Task WithinTimeout(Task task, string what)
    {
        try
        {
            await task.WaitAsync(_requestTimeout);
        }
        catch (TimeoutException e) when (!task.IsCompleted)
        {
            throw new TimeoutException($"{what} did not complete within {_requestTimeout.TotalMilliseconds} ms", e);
        }
    }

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
            await WithinTimeout(() => Documents.UpdateConnectionAsync(id, ClusterName, DatabaseName, ServerKinds.Engine), $"connecting {uri}");
        }

        var ready = _target.WaitForDocumentReady(id);
        await WithinTimeout(_client.NotifyWithParameterObjectAsync("textDocument/didOpen", new
        {
            textDocument = new { uri, languageId = "kql", version, text }
        }), $"textDocument/didOpen for {uri}");
        await WithinTimeout(ready, $"kusto/documentReady for {uri}");
    }

    public Task ChangeAsync(string uri, string text, int version)
    {
        return WithinTimeout(_client.NotifyWithParameterObjectAsync("textDocument/didChange", new
        {
            textDocument = new { uri, version },
            contentChanges = new[] { new { text } }
        }), $"textDocument/didChange for {uri}");
    }

    public Task<JToken?> CompleteAsync(string uri, int line, int character, string? triggerCharacter = null)
    {
        object context = triggerCharacter == null
            ? new { triggerKind = 1 }
            : new { triggerKind = 2, triggerCharacter };

        return WithinTimeout(_client.InvokeWithParameterObjectAsync<JToken?>("textDocument/completion", new
        {
            textDocument = new { uri },
            position = new { line, character },
            context
        }), $"textDocument/completion at {uri}:{line}:{character}");
    }

    /// <summary>
    /// Waits until at least <paramref name="minimumCount"/> diagnostics publishes for <paramref name="uri"/>
    /// have arrived and none has followed for <see cref="DiagnosticsQuietPeriod"/> (400 ms), and returns the
    /// last one. A single edit can publish more than once. The wait observes only that window: a publish
    /// that arrives more than 400 ms after the one before it is not seen, and nothing here shows that
    /// cannot happen. Publishes carry no document version, and a superseded run that is already past its
    /// last cancellation check can still publish later, so the result is the latest publish seen, not
    /// proof that it describes the newest text. Callers that need that compare its content with what only
    /// the newest text produces.
    /// </summary>
    public async Task<JToken> WaitForDiagnosticsAsync(string uri, int minimumCount = 1)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(15);

        while (DateTime.UtcNow < deadline)
        {
            var count = _target.PublishCount(uri);
            if (count >= minimumCount)
            {
                await Task.Delay(DiagnosticsQuietPeriod);
                if (_target.PublishCount(uri) == count)
                {
                    return _target.LastPublish(uri)!;
                }
                continue;
            }
            await Task.Delay(25);
        }

        throw new TimeoutException(
            $"Diagnostics for {uri} did not settle: {_target.PublishCount(uri)} published, {minimumCount} needed, then none for {DiagnosticsQuietPeriod.TotalMilliseconds} ms");
    }

    public int PublishCount(string uri) => _target.PublishCount(uri);

    public async ValueTask DisposeAsync()
    {
        _client.Dispose();
        _silentPeer?.Dispose();
        _server?.Stop();
        await _serverRun.WaitAsync(TimeSpan.FromSeconds(5));
    }

    /// <summary>Receives requests and never answers them.</summary>
    private sealed class SilentTarget(LspTestHost host)
    {
        [JsonRpcMethod("textDocument/completion", UseSingleObjectParameterDeserialization = true)]
        public Task<JToken?> Completion(JToken args)
        {
            Interlocked.Increment(ref host._unansweredRequests);
            return new TaskCompletionSource<JToken?>().Task;
        }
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
