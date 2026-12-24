// SDK gate: unmodified Azure.Storage.Blobs, Azure.Storage.Queues, Azure.Data.Tables and Azure.Messaging.ServiceBus clients
// against the loopback Azure endpoints of a local runtime. Prints one JSON line per step. Env: GATE_STORAGE and GATE_SERVICEBUS (connection
// strings), GATE_PHASE ("full", or "restart": only reads what "full" left behind). Exit 0 when every step is ok.
using System.Text;
using System.Text.Json;
using Azure;
using Azure.Data.Tables;
using Azure.Data.Tables.Sas;
using Azure.Messaging.ServiceBus;
using Azure.Messaging.ServiceBus.Administration;
using Azure.Storage.Blobs;
using Azure.Storage.Blobs.Models;
using Azure.Storage.Blobs.Specialized;
using Azure.Storage.Queues;
using Azure.Storage.Queues.Models;
using Azure.Storage.Sas;

string Env(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set");
var storage = Env("GATE_STORAGE");
var serviceBus = Env("GATE_SERVICEBUS");
var phase = Environment.GetEnvironmentVariable("GATE_PHASE") ?? "full";
var only = Environment.GetEnvironmentVariable("GATE_ONLY"); // a step name prefix, for a manual run
var wait = TimeSpan.FromSeconds(20);
var brief = TimeSpan.FromSeconds(1);
var allOk = true;

void Check(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

void Same<T>(T expected, T actual, string what) =>
    Check(EqualityComparer<T>.Default.Equals(expected, actual), $"{what}: expected {expected}, got {actual}");

async Task Step(string step, Func<Task> action)
{
    if (only is not null && !step.StartsWith(only)) return;
    var ok = true;
    var detail = "";
    try { await action(); }
    catch (Exception ex)
    {
        ok = allOk = false;
        var text = string.IsNullOrEmpty(only) ? $"{ex.GetType().Name}: {ex.Message}" : ex.ToString();
        detail = text.Length > 1500 ? text[..1500] : text;
    }
    Console.WriteLine(JsonSerializer.Serialize(new { step, ok, detail }));
}

async Task<RequestFailedException> Refused(Func<Task> action, int status, string code)
{
    try { await action(); }
    catch (RequestFailedException ex)
    {
        Same(status, ex.Status, "status");
        Same(code, ex.ErrorCode, "error code");
        return ex;
    }
    throw new InvalidOperationException($"expected {status} {code}");
}

async Task<ServiceBusFailureReason> Failure(Func<Task> action)
{
    try { await action(); }
    catch (ServiceBusException ex) { return ex.Reason; }
    throw new InvalidOperationException("expected a ServiceBusException");
}

async Task<string> Peeked(QueueClient queue)
{
    var message = (await queue.PeekMessageAsync()).Value;
    return $"{message.Body}|{message.DequeueCount}";
}

var blobs = new BlobServiceClient(storage);
var queues = new QueueServiceClient(storage);
var tables = new TableServiceClient(storage);
await using var bus = new ServiceBusClient(serviceBus, new ServiceBusClientOptions
{
    RetryOptions = new ServiceBusRetryOptions { MaxRetries = 1, TryTimeout = wait },
});

if (phase == "restart")
{
    await Step("restart.blob", async () =>
    {
        var blob = blobs.GetBlobContainerClient("reports").GetBlobClient("2026/summary.txt");
        Same("kept", (await blob.DownloadContentAsync()).Value.Content.ToString(), "content");
        Same("contoso", (await blob.GetTagsAsync()).Value.Tags["owner"], "tag");
    });
    await Step("restart.queue", async () =>
    {
        var queue = queues.GetQueueClient("kept-queue");
        Same("contoso", (await queue.GetPropertiesAsync()).Value.Metadata["owner"], "metadata");
        Same("survives", (await queue.ReceiveMessageAsync()).Value.Body.ToString(), "body");
    });
    await Step("restart.table", async () =>
    {
        var row = (await tables.GetTableClient("Settings").GetEntityAsync<TableEntity>("p", "kept")).Value;
        Same(5_000_000_000L, row.GetInt64("Big"), "typed value");
    });
    await Step("restart.message", async () =>
    {
        await using var receiver = bus.CreateReceiver("kept");
        var message = await receiver.ReceiveMessageAsync(wait);
        Same("survives", message.Body.ToString(), "body");
        await receiver.CompleteMessageAsync(message);
    });
    return allOk ? 0 : 1;
}

await Step("blob.container", async () =>
{
    var container = blobs.GetBlobContainerClient("reports");
    Check(!(await container.ExistsAsync()).Value, "the container must not exist yet");
    await container.CreateAsync(metadata: new Dictionary<string, string> { ["purpose"] = "gate" });
    Check((await container.ExistsAsync()).Value, "the container must exist");
    Same("gate", (await container.GetPropertiesAsync()).Value.Metadata["purpose"], "container metadata");
    Check(await container.CreateIfNotExistsAsync() is null, "a second create reports the existing container");
    await Refused(() => container.CreateAsync(), 409, "ContainerAlreadyExists");
    var names = new List<string>();
    await foreach (var item in blobs.GetBlobContainersAsync(prefix: "rep")) names.Add(item.Name);
    Same("reports", string.Join(",", names), "listing");
});

await Step("blob.taggedUpload", async () =>
{
    var blob = blobs.GetBlobContainerClient("reports").GetBlobClient("2026/summary.txt");
    var uploaded = await blob.UploadAsync(BinaryData.FromString("kept"), new BlobUploadOptions
    {
        Tags = new Dictionary<string, string> { ["owner"] = "contoso", ["year"] = "2026" },
        Metadata = new Dictionary<string, string> { ["Source"] = "gate" },
        HttpHeaders = new BlobHttpHeaders { ContentType = "text/plain", CacheControl = "no-cache", ContentDisposition = "inline" },
    });
    var downloaded = (await blob.DownloadContentAsync()).Value;
    Same("kept", downloaded.Content.ToString(), "content");
    Same("text/plain", downloaded.Details.ContentType, "content type");
    Same(uploaded.Value.ETag, downloaded.Details.ETag, "etag");
    Same(2L, downloaded.Details.TagCount, "tag count");
    var properties = (await blob.GetPropertiesAsync()).Value;
    Same("gate", properties.Metadata["Source"], "metadata");
    Same("no-cache", properties.CacheControl, "cache control");
    Same("inline", properties.ContentDisposition, "content disposition");
    Same(4L, properties.ContentLength, "length");
    Same(BlobType.Block, properties.BlobType, "blob type");
    Check(properties.CreatedOn > DateTimeOffset.UtcNow.AddHours(-1), "creation time");
});

await Step("blob.tags", async () =>
{
    var container = blobs.GetBlobContainerClient("reports");
    var blob = container.GetBlobClient("2026/tagged.txt");
    await blob.UploadAsync(BinaryData.FromString("tagged"));
    Same(0, (await blob.GetTagsAsync()).Value.Tags.Count, "no tags yet");
    await blob.SetTagsAsync(new Dictionary<string, string> { ["owner"] = "fabrikam & co".Replace("&", "+"), ["year"] = "2025" });
    Same("fabrikam + co", (await blob.GetTagsAsync()).Value.Tags["owner"], "tag");
    var found = new List<string>();
    await foreach (var item in blobs.FindBlobsByTagsAsync("@container = 'reports' AND year >= '2025' AND year < '2026'"))
        found.Add($"{item.BlobContainerName}/{item.BlobName}");
    Same("reports/2026/tagged.txt", string.Join(",", found), "service query");
    found.Clear();
    await foreach (var item in container.FindBlobsByTagsAsync("\"owner\" = 'contoso'")) found.Add(item.BlobName);
    Same("2026/summary.txt", string.Join(",", found), "container query");
    await blob.DeleteAsync();
});

await Step("blob.blocks", async () =>
{
    var container = blobs.GetBlobContainerClient("reports");
    var blob = container.GetBlobClient("large.bin");
    var bytes = new byte[9 * 1024 * 1024 + 7];
    new Random(7).NextBytes(bytes);
    await blob.UploadAsync(new MemoryStream(bytes), new BlobUploadOptions
    {
        Tags = new Dictionary<string, string> { ["size"] = "large" },
        TransferOptions = new Azure.Storage.StorageTransferOptions { InitialTransferSize = 1024 * 1024, MaximumTransferSize = 2 * 1024 * 1024, MaximumConcurrency = 4 },
    });
    var target = new MemoryStream();
    await blob.DownloadToAsync(target, new BlobDownloadToOptions
    {
        TransferOptions = new Azure.Storage.StorageTransferOptions { InitialTransferSize = 1024 * 1024, MaximumTransferSize = 3 * 1024 * 1024, MaximumConcurrency = 3 },
    });
    Check(bytes.AsSpan().SequenceEqual(target.ToArray()), "the bytes must round-trip");
    var range = (await blob.DownloadContentAsync(new BlobDownloadOptions { Range = new HttpRange(1_000_000, 11) })).Value;
    Check(bytes.AsSpan(1_000_000, 11).SequenceEqual(range.Content.ToMemory().Span), "a range must match");
    await Refused(() => blob.DownloadContentAsync(new BlobDownloadOptions { Range = new HttpRange(bytes.Length + 5L, 1) }), 416, "InvalidRange");
    var blocks = container.GetBlockBlobClient("blocks.txt");
    string Id(int n) => Convert.ToBase64String(Encoding.UTF8.GetBytes($"block-{n:0000}"));
    foreach (var n in new[] { 1, 2, 3 }) await blocks.StageBlockAsync(Id(n), new MemoryStream(Encoding.UTF8.GetBytes($"part{n};")));
    Same(3, (await blocks.GetBlockListAsync(BlockListTypes.All)).Value.UncommittedBlocks.Count(), "uncommitted blocks");
    await blocks.CommitBlockListAsync([Id(3), Id(1)]);
    Same("part3;part1;", (await blocks.DownloadContentAsync()).Value.Content.ToString(), "committed order");
    await blocks.StageBlockAsync(Id(4), new MemoryStream(Encoding.UTF8.GetBytes("part4;")));
    await blocks.CommitBlockListAsync([Id(1), Id(4)]);
    Same("part1;part4;", (await blocks.DownloadContentAsync()).Value.Content.ToString(), "a committed block is reused");
});

await Step("blob.conditions", async () =>
{
    var blob = blobs.GetBlobContainerClient("reports").GetBlobClient("conditional.txt");
    var first = (await blob.UploadAsync(BinaryData.FromString("one"))).Value.ETag;
    await Refused(() => blob.UploadAsync(BinaryData.FromString("again")), 409, "BlobAlreadyExists");
    var second = (await blob.UploadAsync(BinaryData.FromString("two"), new BlobUploadOptions { Conditions = new BlobRequestConditions { IfMatch = first } })).Value.ETag;
    Check(first != second, "each write changes the ETag");
    await Refused(() => blob.UploadAsync(BinaryData.FromString("three"), new BlobUploadOptions { Conditions = new BlobRequestConditions { IfMatch = first } }), 412, "ConditionNotMet");
    var unchanged = await blob.DownloadStreamingAsync(new BlobDownloadOptions { Conditions = new BlobRequestConditions { IfNoneMatch = second } });
    Same(304, unchanged.GetRawResponse().Status, "not modified");
    await blob.SetMetadataAsync(new Dictionary<string, string> { ["stage"] = "final" });
    await blob.SetHttpHeadersAsync(new BlobHttpHeaders { ContentType = "text/csv" });
    var properties = (await blob.GetPropertiesAsync()).Value;
    Same("final", properties.Metadata["stage"], "metadata");
    Same("text/csv", properties.ContentType, "content type");
    Check(properties.ETag != second, "a metadata write changes the ETag");
    Same("two", (await blob.DownloadContentAsync()).Value.Content.ToString(), "the content stays");
});

await Step("blob.tagConditions", async () =>
{
    var blob = blobs.GetBlobContainerClient("reports").GetBlobClient("tag-conditions.txt");
    await blob.UploadAsync(BinaryData.FromString("x"), new BlobUploadOptions { Tags = new Dictionary<string, string> { ["state"] = "open" } });
    var unmet = new BlobRequestConditions { TagConditions = "\"state\" = 'closed'" };
    await Refused(() => blob.DownloadContentAsync(new BlobDownloadOptions { Conditions = unmet }), 412, "ConditionNotMet");
    await Refused(() => blob.GetPropertiesAsync(unmet), 412, "ConditionNotMet");
    await Refused(() => blob.UploadAsync(BinaryData.FromString("y"), new BlobUploadOptions { Conditions = unmet }), 412, "ConditionNotMet");
    await Refused(() => blob.GetTagsAsync(unmet), 412, "ConditionNotMet");
    await Refused(() => blob.SetTagsAsync(new Dictionary<string, string>(), unmet), 412, "ConditionNotMet");
    await Refused(() => blob.DeleteAsync(conditions: unmet), 412, "ConditionNotMet");
    var etag = (await blob.GetPropertiesAsync()).Value.ETag;
    await blob.SetTagsAsync(new Dictionary<string, string> { ["state"] = "closed" });
    Same(etag, (await blob.GetPropertiesAsync()).Value.ETag, "tags keep the ETag");
    Same("x", (await blob.DownloadContentAsync(new BlobDownloadOptions { Conditions = unmet })).Value.Content.ToString(), "a met tag condition");
    await Refused(() => blob.SetTagsAsync(Enumerable.Range(0, 11).ToDictionary(n => $"k{n}", n => "v")), 400, "TagsTooLarge");
    await Refused(() => blob.GetPropertiesAsync(new BlobRequestConditions { IfNoneMatch = etag }), 304, "ConditionNotMet");
    await blob.UploadAsync(BinaryData.FromString("z"), overwrite: true);
    Same(0, (await blob.GetTagsAsync()).Value.Tags.Count, "an overwrite removes the tags");
    await blob.DeleteAsync();
    await Refused(() => blob.DeleteAsync(), 404, "BlobNotFound");
});

await Step("blob.list", async () =>
{
    var container = blobs.GetBlobContainerClient("listing");
    await container.CreateIfNotExistsAsync();
    foreach (var name in new[] { "a-b.txt", "a/b c.txt", "a/ü&<1>.txt", "b.txt", "UPPER.txt" })
        await container.GetBlobClient(name).UploadAsync(BinaryData.FromString(name));
    var pages = 0;
    var names = new List<string>();
    await foreach (var page in container.GetBlobsAsync(BlobTraits.Metadata | BlobTraits.Tags, BlobStates.None, null, default).AsPages(pageSizeHint: 2))
    {
        pages++;
        names.AddRange(page.Values.Select(item => item.Name));
    }
    Same("UPPER.txt|a-b.txt|a/b c.txt|a/ü&<1>.txt|b.txt", string.Join("|", names), "names");
    Same(3, pages, "pages");
    var hierarchy = new List<string>();
    await foreach (var item in container.GetBlobsByHierarchyAsync(BlobTraits.None, BlobStates.None, "/", null, default))
        hierarchy.Add(item.IsPrefix ? item.Prefix : item.Blob.Name);
    // The client itself lists the prefixes of a page first.
    Same("a/|UPPER.txt|a-b.txt|b.txt", string.Join("|", hierarchy), "hierarchy");
    Same("a/ü&<1>.txt", (await container.GetBlobClient("a/ü&<1>.txt").DownloadContentAsync()).Value.Content.ToString(), "encoded name");
    Check((await container.GetBlobClient("b.txt").DeleteIfExistsAsync()).Value, "deleted");
    Check(!(await container.GetBlobClient("b.txt").DeleteIfExistsAsync()).Value, "already deleted");
    await Refused(() => container.GetBlobClient("b.txt").DownloadContentAsync(), 404, "BlobNotFound");
    await container.DeleteAsync();
    Check(!(await container.ExistsAsync()).Value, "the container is gone");
});

await Step("blob.sas", async () =>
{
    var container = blobs.GetBlobContainerClient("reports");
    var expires = DateTimeOffset.UtcNow.AddMinutes(10);
    var blob = new BlobClient(container.GetBlobClient("2026/summary.txt").GenerateSasUri(BlobSasPermissions.Read, expires));
    Same("kept", (await blob.DownloadContentAsync()).Value.Content.ToString(), "blob SAS read");
    await Refused(() => blob.DeleteAsync(), 403, "AuthorizationPermissionMismatch");
    var shared = new BlobContainerClient(container.GenerateSasUri(BlobContainerSasPermissions.All, expires));
    await shared.GetBlobClient("sas.txt").UploadAsync(BinaryData.FromString("sas"));
    var account = new BlobServiceClient(blobs.GenerateAccountSasUri(AccountSasPermissions.All, expires, AccountSasResourceTypes.All));
    Check((await account.GetBlobContainerClient("reports").GetBlobClient("sas.txt").DeleteIfExistsAsync()).Value, "account SAS delete");
    var wrongKey = storage.Replace("AccountKey=", "AccountKey=AAAA");
    await Refused(() => new BlobServiceClient(wrongKey).GetBlobContainerClient("reports").GetPropertiesAsync(), 403, "AuthenticationFailed");
});

await Step("queue.lifecycle", async () =>
{
    var queue = queues.GetQueueClient("kept-queue");
    Check(!(await queue.ExistsAsync()).Value, "the queue must not exist yet");
    var metadata = new Dictionary<string, string> { ["owner"] = "gate" };
    Same(201, (await queue.CreateAsync(metadata)).Status, "create");
    Same(204, (await queue.CreateAsync(metadata)).Status, "a repeated create with the same metadata");
    await Refused(() => queue.CreateAsync(new Dictionary<string, string> { ["owner"] = "other" }), 409, "QueueAlreadyExists");
    await queue.SetMetadataAsync(new Dictionary<string, string> { ["owner"] = "contoso" });
    await queue.SendMessageAsync("survives");
    var properties = (await queue.GetPropertiesAsync()).Value;
    Same("contoso|1", $"{properties.Metadata["owner"]}|{properties.ApproximateMessagesCount}", "properties");
    var other = (await queues.CreateQueueAsync("kept-second")).Value;
    var names = new List<string>();
    await foreach (var page in queues.GetQueuesAsync(QueueTraits.Metadata, "kept-").AsPages(pageSizeHint: 1))
        names.AddRange(page.Values.Select(item => $"{item.Name}:{item.Metadata?.Count ?? 0}"));
    Same("kept-queue:1,kept-second:0", string.Join(",", names), "listing");
    Same(204, (await other.DeleteAsync()).Status, "delete");
    await Refused(() => other.DeleteAsync(), 404, "QueueNotFound");
    await Refused(() => other.SendMessageAsync("x"), 404, "QueueNotFound");
    Check(!(await other.DeleteIfExistsAsync()).Value, "already deleted");
});

await Step("queue.messages", async () =>
{
    var queue = (await queues.CreateQueueAsync("messages")).Value;
    Same(0, (await queue.ReceiveMessagesAsync(5)).Value.Length, "an empty queue");
    var sent = (await queue.SendMessageAsync("one <&> ü")).Value;
    Same(TimeSpan.FromDays(7), sent.ExpirationTime - sent.InsertionTime, "default time to live");
    Same("one <&> ü|0", await Peeked(queue), "peek");
    var got = (await queue.ReceiveMessageAsync(TimeSpan.FromSeconds(30))).Value;
    Same($"{sent.MessageId}|one <&> ü|1", $"{got.MessageId}|{got.Body}|{got.DequeueCount}", "receive");
    Check(got.NextVisibleOn > DateTimeOffset.UtcNow.AddSeconds(5), "hidden for the visibility timeout");
    Check((await queue.ReceiveMessageAsync()).Value is null, "a received message is hidden");
    var updated = (await queue.UpdateMessageAsync(got.MessageId, got.PopReceipt, "two", TimeSpan.Zero)).Value;
    Check(updated.PopReceipt != got.PopReceipt, "an update gives a new receipt");
    await Refused(() => queue.DeleteMessageAsync(got.MessageId, got.PopReceipt), 404, "MessageNotFound");
    await Refused(() => queue.UpdateMessageAsync(got.MessageId, got.PopReceipt, "late"), 404, "MessageNotFound");
    await Refused(() => queue.DeleteMessageAsync(got.MessageId, "malformed"), 400, "PopReceiptMismatch");
    Same("two|1", await Peeked(queue), "an update changes the text and not the dequeue count");
    var again = (await queue.ReceiveMessageAsync(TimeSpan.FromSeconds(1))).Value;
    Same("two|2", $"{again.Body}|{again.DequeueCount}", "visible again");
    await Task.Delay(1200);
    Same(204, (await queue.DeleteMessageAsync(again.MessageId, again.PopReceipt)).Status, "the last receipt deletes after the timeout");
    Check((await queue.PeekMessageAsync()).Value is null, "the queue is empty");

    foreach (var n in Enumerable.Range(0, 5)) await queue.SendMessageAsync($"m{n}");
    var batch = (await queue.ReceiveMessagesAsync(3)).Value;
    Same("m0,m1,m2", string.Join(",", batch.Select(item => item.Body.ToString())), "several messages");
    await queue.ClearMessagesAsync();
    Same(0, (await queue.GetPropertiesAsync()).Value.ApproximateMessagesCount, "cleared");
    await Refused(() => queue.ReceiveMessagesAsync(33), 400, "OutOfRangeQueryParameterValue");
    await queue.DeleteAsync();
    Check(!(await queue.ExistsAsync()).Value, "the queue is gone");
});

await Step("queue.time", async () =>
{
    var queue = (await queues.CreateQueueAsync("timed")).Value;
    await queue.SendMessageAsync("short", timeToLive: TimeSpan.FromSeconds(1));
    await queue.SendMessageAsync("delayed", visibilityTimeout: TimeSpan.FromSeconds(1));
    var forever = (await queue.SendMessageAsync("forever", timeToLive: TimeSpan.FromSeconds(-1))).Value;
    Same(9999, forever.ExpirationTime.Year, "a message that never expires");
    await Task.Delay(1500);
    var left = (await queue.ReceiveMessagesAsync(10)).Value.Select(item => item.Body.ToString()).Order();
    Same("delayed,forever", string.Join(",", left), "an expired message is gone and a delayed one is due");
    var sas = new QueueClient(queue.GenerateSasUri(Azure.Storage.Sas.QueueSasPermissions.Add, DateTimeOffset.UtcNow.AddMinutes(10)));
    await sas.SendMessageAsync("signed");
    await Refused(() => sas.ReceiveMessageAsync(), 403, "AuthorizationPermissionMismatch");
    var encoded = new QueueClient(storage, "timed", new QueueClientOptions { MessageEncoding = QueueMessageEncoding.Base64 });
    await queue.ClearMessagesAsync();
    await encoded.SendMessageAsync(BinaryData.FromBytes([0, 255]));
    Same("AP8=", (await queue.PeekMessageAsync()).Value.Body.ToString(), "Base64 text stays as sent");
    Same("0,255", string.Join(",", (await encoded.ReceiveMessageAsync()).Value.Body.ToArray()), "Base64 client");
});

// The flow Queues connector created this queue and its message, and reads the reply afterwards.
await Step("queue.flow", async () =>
{
    var queue = queues.GetQueueClient("flow-orders");
    var got = (await queue.ReceiveMessageAsync()).Value;
    Same("from a flow", got.Body.ToString(), "a message of the connector");
    await queue.DeleteMessageAsync(got.MessageId, got.PopReceipt);
    await queue.SendMessageAsync("from a client");
});

await Step("table.lifecycle", async () =>
{
    var table = tables.GetTableClient("Settings");
    Check((await tables.CreateTableIfNotExistsAsync("Settings")) is not null, "created");
    await table.CreateIfNotExistsAsync();
    await Refused(() => table.CreateAsync(), 409, "TableAlreadyExists");
    var id = Guid.Parse("6f0e1f8e-8a71-4d0c-9d6b-2f6f0f1f2a3b");
    var at = new DateTimeOffset(2026, 1, 2, 3, 4, 5, TimeSpan.Zero);
    await table.UpsertEntityAsync(new TableEntity("p", "kept")
    {
        ["Name"] = "first", ["Count"] = 3, ["Big"] = 5_000_000_000L, ["Ratio"] = 2.0, ["On"] = true,
        ["Id"] = id, ["At"] = at, ["Raw"] = new byte[] { 0, 255, 7 },
    });
    var row = (await table.GetEntityAsync<TableEntity>("p", "kept")).Value;
    Same("first", row.GetString("Name"), "string");
    Same(3, row.GetInt32("Count"), "int");
    Same(5_000_000_000L, row.GetInt64("Big"), "long");
    Same(2.0, row.GetDouble("Ratio"), "double");
    Same(true, row.GetBoolean("On"), "bool");
    Same(id, row.GetGuid("Id"), "guid");
    Same(at, row.GetDateTimeOffset("At"), "date");
    Same("0,255,7", string.Join(",", row.GetBinary("Raw")!), "binary");
    Check(row.Timestamp > DateTimeOffset.UtcNow.AddHours(-1), "timestamp");
    await table.UpsertEntityAsync(new TableEntity("p", "kept") { ["Name"] = "merged" });
    row = (await table.GetEntityAsync<TableEntity>("p", "kept")).Value;
    Same("merged", row.GetString("Name"), "merged value");
    Same(5_000_000_000L, row.GetInt64("Big"), "a merge keeps other properties");
    await table.UpdateEntityAsync(new TableEntity("p", "kept") { ["Name"] = "etag", ["Big"] = 5_000_000_000L }, row.ETag, TableUpdateMode.Replace);
    await Refused(() => table.UpdateEntityAsync(new TableEntity("p", "kept") { ["Name"] = "stale" }, row.ETag), 412, "UpdateConditionNotSatisfied");
    row = (await table.GetEntityAsync<TableEntity>("p", "kept")).Value;
    Check(!row.ContainsKey("Count"), "a replace drops other properties");
    await Refused(() => table.AddEntityAsync(new TableEntity("p", "kept")), 409, "EntityAlreadyExists");
    await Refused(() => table.GetEntityAsync<TableEntity>("p", "missing"), 404, "ResourceNotFound");
    Check(!(await table.GetEntityIfExistsAsync<TableEntity>("p", "missing")).HasValue, "missing entity");
});

await Step("table.query", async () =>
{
    var table = tables.GetTableClient("Orders");
    await table.CreateAsync();
    var actions = Enumerable.Range(0, 60).Select(n => new TableTransactionAction(TableTransactionActionType.Add,
        new TableEntity("north", $"r{n:000}") { ["Rank"] = n, ["Total"] = 10_000_000_000L + n, ["Due"] = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero).AddDays(n), ["Label"] = n % 2 == 0 ? "O'Even" : "Odd" }));
    Same(60, (await table.SubmitTransactionAsync(actions)).Value.Count, "transaction results");
    await table.AddEntityAsync(new TableEntity("south", "r000") { ["Rank"] = 1 });
    async Task<string> Query(FormattableString filter, IEnumerable<string>? select = null)
    {
        var found = new List<string>();
        await foreach (var item in table.QueryAsync<TableEntity>(TableClient.CreateQueryFilter(filter), select: select)) found.Add(item.RowKey ?? "-");
        return string.Join(",", found);
    }
    Same("r002,r003", await Query($"PartitionKey eq 'north' and Rank gt {1} and Rank le {3}"), "integer range");
    Same("r059", await Query($"Total ge {10_000_000_059L}"), "long comparison");
    Same("r058", await Query($"Label eq {"O'Even"} and Rank gt {57}"), "quoted text");
    Same("r059", await Query($"Due ge {new DateTimeOffset(2026, 3, 1, 0, 0, 0, TimeSpan.Zero)}"), "date comparison");
    Same("r000,r000", await Query($"not (Rank gt {0}) or PartitionKey eq {"south"}"), "or and not");
    var pages = 0;
    var rows = 0;
    await foreach (var page in table.QueryAsync<TableEntity>("PartitionKey eq 'north'", maxPerPage: 25, select: ["RowKey", "Rank"]).AsPages())
    {
        pages++;
        rows += page.Values.Count;
        Check(page.Values.All(item => item.ContainsKey("Rank") && !item.ContainsKey("Label")), "$select");
    }
    Same("3/60", $"{pages}/{rows}", "continuation");
    try
    {
        await table.SubmitTransactionAsync([
            new TableTransactionAction(TableTransactionActionType.UpsertMerge, new TableEntity("north", "new")),
            new TableTransactionAction(TableTransactionActionType.Add, new TableEntity("north", "r001")),
        ]);
        throw new InvalidOperationException("the transaction must fail");
    }
    catch (TableTransactionFailedException ex)
    {
        Same("EntityAlreadyExists", ex.ErrorCode, "transaction error");
        Same(1, ex.FailedTransactionActionIndex, "failed action");
    }
    Check(!(await table.GetEntityIfExistsAsync<TableEntity>("north", "new")).HasValue, "a failed transaction writes nothing");
    await table.DeleteEntityAsync("north", "r001");
    Same("", await Query($"RowKey eq 'r001'"), "deleted entity");
    var sas = new TableClient(table.GenerateSasUri(TableSasPermissions.Read, DateTimeOffset.UtcNow.AddMinutes(10)));
    Same(0, (await sas.GetEntityAsync<TableEntity>("north", "r000")).Value.GetInt32("Rank"), "table SAS read");
    await Refused(() => sas.DeleteEntityAsync("north", "r000"), 403, "AuthorizationPermissionMismatch");
    var names = new List<string>();
    await foreach (var item in tables.QueryAsync("TableName ge 'O'")) names.Add(item.Name);
    Same("Orders,Settings", string.Join(",", names), "table listing");
    await table.DeleteAsync();
    await Refused(() => table.AddEntityAsync(new TableEntity("a", "b")), 404, "TableNotFound");
});

await Step("table.refusals", async () =>
{
    var table = tables.GetTableClient("Refusals");
    await table.CreateAsync();
    await table.AddEntityAsync(new TableEntity("p", "one"));
    await Refused(() => table.UpdateEntityAsync(new TableEntity("p", "none"), ETag.All), 404, "ResourceNotFound");
    Same(404, (await table.DeleteEntityAsync("p", "none")).Status, "deleting a missing entity is no exception");
    await Refused(() => table.AddEntityAsync(new TableEntity("p", "a/b")), 400, "OutOfRangeInput");
    await Refused(() => table.AddEntityAsync(new TableEntity("p", "long") { ["Text"] = new string('x', 40_000) }), 400, "PropertyValueTooLarge");
    TableTransactionAction Add(string partition, string row) => new(TableTransactionActionType.Add, new TableEntity(partition, row));
    async Task Batch(IEnumerable<TableTransactionAction> actions, int status, string code, int index)
    {
        try { await table.SubmitTransactionAsync(actions); }
        catch (TableTransactionFailedException ex)
        {
            Same($"{status} {code} {index}", $"{ex.Status} {ex.ErrorCode} {ex.FailedTransactionActionIndex}", "transaction failure");
            return;
        }
        throw new InvalidOperationException($"expected {code}");
    }
    await Batch([Add("p", "two"), new(TableTransactionActionType.UpdateMerge, new TableEntity("p", "none"), ETag.All)], 404, "ResourceNotFound", 1);
    await Batch([Add("p", "two"), new(TableTransactionActionType.UpdateMerge, new TableEntity("p", "one"), new ETag("W/\"datetime'2000-01-01T00%3A00%3A00Z'\""))], 412, "UpdateConditionNotSatisfied", 1);
    await Batch([Add("p", "two"), Add("q", "three")], 400, "CommandsInBatchActOnDifferentPartitions", 1);
    await Batch([Add("p", "two"), Add("p", "two")], 400, "InvalidDuplicateRow", 1);
    await Batch(Enumerable.Range(0, 101).Select(n => Add("p", $"many{n}")), 400, "InvalidInput", 99);
    var rows = new List<string>();
    await foreach (var row in table.QueryAsync<TableEntity>()) rows.Add(row.RowKey);
    Same("one", string.Join(",", rows), "failed transactions wrote nothing");
    Same(204, (await table.DeleteAsync()).Status, "table deletion");
    Same(404, (await table.DeleteAsync()).Status, "deleting a missing table is no exception");
});

await Step("bus.queue", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders");
    var id = Guid.NewGuid();
    var sent = new ServiceBusMessage(BinaryData.FromBytes([0, 1, 255]))
    {
        MessageId = "m-1", CorrelationId = "c-1", Subject = "created", To = "billing", ReplyTo = "answers", ContentType = "application/octet-stream",
        ApplicationProperties = { ["int"] = 7, ["guid"] = id, ["flag"] = true, ["text"] = "ü" },
    };
    await sender.SendMessageAsync(sent);
    var got = await receiver.ReceiveMessageAsync(wait);
    Same("0,1,255", string.Join(",", got.Body.ToArray()), "body");
    Same("m-1|c-1|created|billing|answers|application/octet-stream", $"{got.MessageId}|{got.CorrelationId}|{got.Subject}|{got.To}|{got.ReplyTo}|{got.ContentType}", "properties");
    Same(7, (int)got.ApplicationProperties["int"], "int property");
    Same(id, (Guid)got.ApplicationProperties["guid"], "guid property");
    Same(1, got.DeliveryCount, "delivery count");
    Check(got.LockedUntil > DateTimeOffset.UtcNow, "locked until");
    Check(got.SequenceNumber > 0 && got.EnqueuedTime > DateTimeOffset.UtcNow.AddMinutes(-5), "sequence and time");
    var until = got.LockedUntil;
    await Task.Delay(50);
    await receiver.RenewMessageLockAsync(got);
    Check(got.LockedUntil > until, "the lock is renewed");
    await receiver.AbandonMessageAsync(got, new Dictionary<string, object> { ["retried"] = "yes" });
    var again = await receiver.ReceiveMessageAsync(wait);
    Same(2, again.DeliveryCount, "abandon counts a delivery");
    Same("yes", (string)again.ApplicationProperties["retried"], "modified property");
    Same(id, (Guid)again.ApplicationProperties["guid"], "kept property");
    await receiver.CompleteMessageAsync(again);
    Check(await receiver.ReceiveMessageAsync(brief) is null, "the queue is empty");
    Same(ServiceBusFailureReason.MessageLockLost, await Failure(() => receiver.CompleteMessageAsync(again)), "a settled message");
});

await Step("bus.batch", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders", new ServiceBusReceiverOptions { ReceiveMode = ServiceBusReceiveMode.ReceiveAndDelete, PrefetchCount = 5 });
    using var batch = await sender.CreateMessageBatchAsync();
    for (var n = 0; n < 12; n++) Check(batch.TryAddMessage(new ServiceBusMessage($"b{n}") { MessageId = "same" }), "fits the batch");
    await sender.SendMessagesAsync(batch);
    await sender.SendMessageAsync(new ServiceBusMessage(new string('x', 200_000)));
    var bodies = new List<string>();
    while (bodies.Count < 13)
    {
        var page = await receiver.ReceiveMessagesAsync(20, wait);
        Check(page.Count > 0, $"only {bodies.Count} messages arrived");
        bodies.AddRange(page.Select(item => item.Body.ToString()));
    }
    Same(string.Join(",", Enumerable.Range(0, 12).Select(n => $"b{n}")), string.Join(",", bodies.Take(12)), "order");
    Same(200_000, bodies[12].Length, "a message larger than one frame");
});

await Step("bus.topicTo", async () =>
{
    await using var sender = bus.CreateSender("events");
    await using var billing = bus.CreateReceiver("events", "billing");
    await using var shipping = bus.CreateReceiver("events", "shipping");
    await using var audit = bus.CreateReceiver("events", "audit");
    await sender.SendMessageAsync(new ServiceBusMessage("for billing") { To = "billing" });
    var got = await billing.ReceiveMessageAsync(wait);
    Same("for billing", got.Body.ToString(), "matching subscription");
    await billing.CompleteMessageAsync(got);
    Check(await shipping.ReceiveMessageAsync(brief) is null, "another subscription receives nothing");
    var copy = await audit.ReceiveMessageAsync(wait);
    Same("billing", copy.To, "a subscription without filters receives every message");
    await audit.CompleteMessageAsync(copy);
});

await Step("bus.deadLetter", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders");
    await using var dead = bus.CreateReceiver("orders", new ServiceBusReceiverOptions { SubQueue = SubQueue.DeadLetter });
    await sender.SendMessageAsync(new ServiceBusMessage("bad"));
    await receiver.DeadLetterMessageAsync(await receiver.ReceiveMessageAsync(wait), "invalid", "not an order");
    var letter = await dead.ReceiveMessageAsync(wait);
    Same("bad|invalid|not an order", $"{letter.Body}|{letter.DeadLetterReason}|{letter.DeadLetterErrorDescription}", "explicit dead letter");
    await dead.CompleteMessageAsync(letter);
    await sender.SendMessageAsync(new ServiceBusMessage("poison"));
    for (var n = 0; n < 3; n++) await receiver.AbandonMessageAsync(await receiver.ReceiveMessageAsync(wait));
    letter = await dead.ReceiveMessageAsync(wait);
    Same("poison|MaxDeliveryCountExceeded", $"{letter.Body}|{letter.DeadLetterReason}", "maximum delivery count");
    await dead.CompleteMessageAsync(letter);
});

await Step("bus.scheduled", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders");
    var due = DateTimeOffset.UtcNow.AddSeconds(2);
    await sender.ScheduleMessageAsync(new ServiceBusMessage("later"), due);
    var cancelled = await sender.ScheduleMessageAsync(new ServiceBusMessage("never"), due);
    await sender.CancelScheduledMessageAsync(cancelled);
    Same(ServiceBusMessageState.Scheduled, (await receiver.PeekMessageAsync()).State, "peeked state");
    var got = await receiver.ReceiveMessageAsync(wait);
    Same("later", got.Body.ToString(), "body");
    Check(DateTimeOffset.UtcNow >= due.AddMilliseconds(-50), "not before its time");
    await receiver.CompleteMessageAsync(got);
    Check(await receiver.ReceiveMessageAsync(brief) is null, "the cancelled message never arrives");
});

await Step("bus.defer", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders");
    await sender.SendMessageAsync(new ServiceBusMessage("wait for me"));
    var got = await receiver.ReceiveMessageAsync(wait);
    await receiver.DeferMessageAsync(got);
    Check(await receiver.ReceiveMessageAsync(brief) is null, "a deferred message is not delivered");
    var deferred = await receiver.ReceiveDeferredMessageAsync(got.SequenceNumber);
    Same("wait for me", deferred.Body.ToString(), "deferred body");
    await receiver.CompleteMessageAsync(deferred);
    Same(ServiceBusFailureReason.MessageNotFound, await Failure(() => receiver.ReceiveDeferredMessageAsync(got.SequenceNumber)), "after completion");
});

await Step("bus.settlement", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders");
    await using var dead = bus.CreateReceiver("orders", new ServiceBusReceiverOptions { SubQueue = SubQueue.DeadLetter });
    await sender.SendMessageAsync(new ServiceBusMessage("settled"));
    var got = await receiver.ReceiveMessageAsync(wait);
    await receiver.CompleteMessageAsync(got);
    await receiver.AbandonMessageAsync(got); // no exception, as the service
    Same(ServiceBusFailureReason.MessageLockLost, await Failure(() => receiver.RenewMessageLockAsync(got)), "renewal after completion");
    await sender.SendMessageAsync(new ServiceBusMessage("poison"));
    for (var n = 0; n < 3; n++) await receiver.AbandonMessageAsync(await receiver.ReceiveMessageAsync(wait));
    var letter = await dead.ReceiveMessageAsync(wait);
    Same("Message could not be consumed after 3 delivery attempts.", letter.DeadLetterErrorDescription, "description");
    Same(4, letter.DeliveryCount, "delivery count in the dead-letter queue");
    await dead.CompleteMessageAsync(letter);

    await using var brieflyLocked = bus.CreateReceiver("short");
    await using var toShort = bus.CreateSender("short");
    await toShort.SendMessageAsync(new ServiceBusMessage("late"));
    var late = await brieflyLocked.ReceiveMessageAsync(wait);
    await Task.Delay(1200);
    Same(ServiceBusFailureReason.MessageLockLost, await Failure(() => brieflyLocked.CompleteMessageAsync(late)), "completion after the lock ended");
    await brieflyLocked.AbandonMessageAsync(late);
});

await Step("bus.activation", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var receiver = bus.CreateReceiver("orders");
    var number = await sender.ScheduleMessageAsync(new ServiceBusMessage("later"), DateTimeOffset.UtcNow.AddSeconds(1));
    var got = await receiver.ReceiveMessageAsync(wait);
    Check(got.SequenceNumber != number, "activation gives a new sequence number");
    Same(ServiceBusMessageState.Scheduled, got.State, "the state stays Scheduled");
    await receiver.CompleteMessageAsync(got);
    number = await sender.ScheduleMessageAsync(new ServiceBusMessage("past"), DateTimeOffset.UtcNow.AddMinutes(-1));
    got = await receiver.ReceiveMessageAsync(wait);
    Same(number, got.SequenceNumber, "a time in the past keeps the number");
    await receiver.CompleteMessageAsync(got);
    number = await sender.ScheduleMessageAsync(new ServiceBusMessage("never"), DateTimeOffset.UtcNow.AddHours(1));
    await sender.CancelScheduledMessageAsync(number);
    await sender.CancelScheduledMessageAsync(number); // no exception, as the service
    Same(ServiceBusFailureReason.MessageNotFound, await Failure(() => sender.CancelScheduledMessageAsync(999_999)), "an unknown number");
});

await Step("bus.expiry", async () =>
{
    await using var sender = bus.CreateSender("expiring");
    await using var dead = bus.CreateReceiver("expiring", new ServiceBusReceiverOptions { SubQueue = SubQueue.DeadLetter });
    await sender.SendMessageAsync(new ServiceBusMessage("short") { TimeToLive = TimeSpan.FromMilliseconds(300) });
    var letter = await dead.ReceiveMessageAsync(wait);
    Same("TTLExpiredException|The message expired and was dead lettered.", $"{letter.DeadLetterReason}|{letter.DeadLetterErrorDescription}", "expiry");
    await dead.CompleteMessageAsync(letter);
});

await Step("bus.unmatched", async () =>
{
    await using var sender = bus.CreateSender("events");
    await using var billing = bus.CreateReceiver("events", "billing");
    await sender.SendMessageAsync(new ServiceBusMessage("other case") { To = "Billing" });
    Check(await billing.ReceiveMessageAsync(brief) is null, "To compares with its case");
    await using var toNobody = bus.CreateSender("quiet");
    await toNobody.SendMessageAsync(new ServiceBusMessage("dropped"));
    await using var audit = bus.CreateReceiver("events", "audit", new ServiceBusReceiverOptions { ReceiveMode = ServiceBusReceiveMode.ReceiveAndDelete });
    Same("other case", (await audit.ReceiveMessageAsync(wait)).Body.ToString(), "receive and delete");
});

await Step("bus.processor", async () =>
{
    await using var sender = bus.CreateSender("orders");
    await using var processor = bus.CreateProcessor("orders", new ServiceBusProcessorOptions { MaxConcurrentCalls = 3 });
    var seen = new System.Collections.Concurrent.ConcurrentBag<string>();
    var done = new TaskCompletionSource();
    processor.ProcessMessageAsync += args =>
    {
        seen.Add(args.Message.Body.ToString());
        if (seen.Count == 10) done.TrySetResult();
        return Task.CompletedTask;
    };
    processor.ProcessErrorAsync += args => { done.TrySetException(args.Exception); return Task.CompletedTask; };
    await processor.StartProcessingAsync();
    await sender.SendMessagesAsync(Enumerable.Range(0, 10).Select(n => new ServiceBusMessage($"p{n}")));
    await done.Task.WaitAsync(wait);
    await processor.StopProcessingAsync();
    Same(10, seen.Distinct().Count(), "each message once");
});

await Step("bus.sessions", async () =>
{
    await using var sender = bus.CreateSender("steps");
    var refused = false;
    try { await sender.SendMessageAsync(new ServiceBusMessage("no session")); }
    catch (InvalidOperationException) { refused = true; }
    Check(refused, "a message needs a session");
    await sender.SendMessagesAsync([
        new ServiceBusMessage("a1") { SessionId = "a" }, new ServiceBusMessage("b1") { SessionId = "b" }, new ServiceBusMessage("a2") { SessionId = "a" },
    ]);
    await using (var a = await bus.AcceptNextSessionAsync("steps"))
    {
        Same("a", a.SessionId, "the session with the oldest message");
        Check(a.SessionLockedUntil > DateTimeOffset.UtcNow && a.SessionLockedUntil < DateTimeOffset.UtcNow.AddMinutes(6), "session lock");
        Same(ServiceBusFailureReason.SessionCannotBeLocked, await Failure(() => bus.AcceptSessionAsync("steps", "a")), "a locked session");
        await a.SetSessionStateAsync(BinaryData.FromString("step 1"));
        Same("step 1", (await a.GetSessionStateAsync()).ToString(), "state");
        await a.RenewSessionLockAsync();
        foreach (var body in new[] { "a1", "a2" })
        {
            var got = await a.ReceiveMessageAsync(wait);
            Same($"{body}|a", $"{got.Body}|{got.SessionId}", "order in the session");
            await a.CompleteMessageAsync(got);
        }
        Check(await a.ReceiveMessageAsync(brief) is null, "another session's message stays away");
    }
    await using (var again = await bus.AcceptSessionAsync("steps", "a"))
    {
        Same("step 1", (await again.GetSessionStateAsync()).ToString(), "the state outlives the lock");
        await again.SetSessionStateAsync(null);
    }
    await using var processor = bus.CreateSessionProcessor("steps");
    var done = new TaskCompletionSource<string>();
    processor.ProcessMessageAsync += args => { done.TrySetResult($"{args.Message.Body}|{args.SessionId}"); return Task.CompletedTask; };
    processor.ProcessErrorAsync += args => { done.TrySetException(args.Exception); return Task.CompletedTask; };
    await processor.StartProcessingAsync();
    Same("b1|b", await done.Task.WaitAsync(wait), "session processor");
    await processor.StopProcessingAsync();
});

await Step("bus.rules", async () =>
{
    await using var sender = bus.CreateSender("news");
    await using var receiver = bus.CreateReceiver("news", "all", new ServiceBusReceiverOptions { ReceiveMode = ServiceBusReceiveMode.ReceiveAndDelete });
    await using var rules = bus.CreateRuleManager("news", "all");
    async Task<string> Names()
    {
        var names = new List<string>();
        await foreach (var rule in rules.GetRulesAsync()) names.Add($"{rule.Name}:{rule.Filter.GetType().Name}:{(rule.Action as SqlRuleAction)?.SqlExpression}");
        return string.Join(",", names);
    }
    Same("$Default:TrueRuleFilter:", await Names(), "the default rule");
    await rules.DeleteRuleAsync("$Default");
    await rules.CreateRuleAsync(new CreateRuleOptions("big", new SqlRuleFilter("quantity > 10 AND sys.Label = 'order'")) { Action = new SqlRuleAction("SET priority = 'high'") });
    await rules.CreateRuleAsync("east", new CorrelationRuleFilter { To = "east", ApplicationProperties = { ["kind"] = 1 } });
    Same("big:SqlRuleFilter:SET priority = 'high',east:CorrelationRuleFilter:", await Names(), "the new rules");
    Same(ServiceBusFailureReason.MessagingEntityAlreadyExists, await Failure(() => rules.CreateRuleAsync("east", new TrueRuleFilter())), "a taken name");
    Same(ServiceBusFailureReason.MessagingEntityNotFound, await Failure(() => rules.DeleteRuleAsync("none")), "an unknown rule");
    await sender.SendMessagesAsync([
        new ServiceBusMessage("small") { Subject = "order", ApplicationProperties = { ["quantity"] = 1 } },
        new ServiceBusMessage("big") { Subject = "order", ApplicationProperties = { ["quantity"] = 11 } },
        new ServiceBusMessage("east") { To = "east", ApplicationProperties = { ["kind"] = 1 } },
    ]);
    var big = await receiver.ReceiveMessageAsync(wait);
    Same("big|high", $"{big.Body}|{big.ApplicationProperties["priority"]}", "SQL filter and action");
    Same("east", (await receiver.ReceiveMessageAsync(wait)).Body.ToString(), "correlation filter");
    Check(await receiver.ReceiveMessageAsync(brief) is null, "no rule takes the small order");
});

await Step("bus.refusals", async () =>
{
    Same(ServiceBusFailureReason.MessagingEntityNotFound, await Failure(async () =>
    {
        await using var sender = bus.CreateSender("undeclared");
        await sender.SendMessageAsync(new ServiceBusMessage("x"));
    }), "an undeclared entity");
    await using var stranger = new ServiceBusClient(serviceBus.Replace("SharedAccessKey=", "SharedAccessKey=x"));
    await using var refused = stranger.CreateSender("orders");
    try
    {
        await refused.SendMessageAsync(new ServiceBusMessage("x"));
        throw new InvalidOperationException("a wrong key must be refused");
    }
    catch (UnauthorizedAccessException) { }
});

await Step("bus.leave", async () =>
{
    await using var sender = bus.CreateSender("kept");
    await sender.SendMessageAsync(new ServiceBusMessage("survives"));
});

return allOk ? 0 : 1;
