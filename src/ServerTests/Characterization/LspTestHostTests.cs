// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

namespace Tests.Characterization;

[TestClass]
public sealed class LspTestHostTests
{
    [TestMethod]
    [Timeout(10000)]
    public async Task CompleteAsync_FailsOnItsOwn_WhenTheServerNeverAnswers()
    {
        await using var host = LspTestHost.StartUnanswered(TimeSpan.FromMilliseconds(500));

        var error = await Assert.ThrowsExactlyAsync<TimeoutException>(
            () => host.CompleteAsync("file:///c:/test/unanswered.kql", 0, 0));

        StringAssert.Contains(error.Message, "textDocument/completion");
        Assert.AreEqual(1, host.UnansweredRequests, "the request never reached the peer, so this did not test a server that never answers");
    }
}
