using System.Diagnostics;
using System.Net;
using System.Text.Json;
using Azure.Messaging.ServiceBus;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Contoso.Orders;

public sealed record Order(string Id, int Quantity);

public sealed class OrderFunctions(OrderLog log, IClock clock, ServiceBusClient client, ServiceBusSender topic, ILogger<OrderFunctions> logger)
{
    [Function("SubmitOrder")]
    public async Task<HttpResponseData> Submit(
        [HttpTrigger(AuthorizationLevel.Function, "post", Route = "orders/{id:int}")] HttpRequestData request, int id)
    {
        var body = await new StreamReader(request.Body).ReadToEndAsync();
        var order = JsonSerializer.Deserialize<Order>(body, JsonSerializerOptions.Web)! with { Id = id.ToString() };
        await topic.SendMessageAsync(new ServiceBusMessage(BinaryData.FromObjectAsJson(order))
        {
            To = request.Query["to"] ?? "billing",
            MessageId = $"order-{id}",
            CorrelationId = "invented-correlation",
            Subject = "submitted",
            ApplicationProperties = { ["region"] = "north", ["priority"] = 3 },
        });
        var response = request.CreateResponse(HttpStatusCode.Accepted);
        response.Headers.Add("x-order", id.ToString());
        response.Cookies.Append("order", id.ToString());
        await response.WriteStringAsync($"accepted {order.Quantity}");
        return response;
    }

    [Function("ReadLog")]
    public async Task<HttpResponseData> ReadLog([HttpTrigger(AuthorizationLevel.Anonymous, "get", Route = "log")] HttpRequestData request)
    {
        var response = request.CreateResponse(HttpStatusCode.OK);
        await response.WriteAsJsonAsync(new
        {
            log.Entries, log.Invocations, clock.Today, Greeting = Environment.GetEnvironmentVariable("Greeting"),
        });
        return response;
    }

    /// <summary>What a function beside Mirage reaches: the local organization with a managed identity token, and no other host.</summary>
    [Function("Reach")]
    public async Task<HttpResponseData> Reach([HttpTrigger(AuthorizationLevel.Anonymous, "get", Route = "reach")] HttpRequestData request)
    {
        static string Variable(string name) => Environment.GetEnvironmentVariable(name)!;
        var origin = Variable("MIRAGE_DATAVERSE_ORIGIN");
        using var http = new HttpClient();
        using var ask = new HttpRequestMessage(HttpMethod.Get,
            $"{Variable("IDENTITY_ENDPOINT")}?api-version=2019-08-01&resource={Uri.EscapeDataString(origin)}");
        ask.Headers.Add("X-IDENTITY-HEADER", Variable("IDENTITY_HEADER"));
        using var granted = await http.SendAsync(ask);
        using var token = JsonDocument.Parse(await granted.Content.ReadAsStringAsync());
        using var call = new HttpRequestMessage(HttpMethod.Get, $"{origin}/api/data/v9.2/WhoAmI");
        call.Headers.Authorization = new("Bearer", token.RootElement.GetProperty("access_token").GetString());
        using var answer = await http.SendAsync(call);
        string external;
        try
        {
            using var _ = await http.GetAsync("https://contoso.example.test/");
            external = "reached";
        }
        catch (Exception error)
        {
            external = error.GetBaseException().Message;
        }
        var response = request.CreateResponse(HttpStatusCode.OK);
        await response.WriteAsJsonAsync(new { WhoAmI = (int)answer.StatusCode, External = external });
        return response;
    }

    /// <summary>Starts this program again, with nothing on its standard input.</summary>
    [Function("Child")]
    public async Task<HttpResponseData> Child([HttpTrigger(AuthorizationLevel.Anonymous, "get", Route = "child")] HttpRequestData request)
    {
        using var child = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, [typeof(OrderFunctions).Assembly.Location, "child"])
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
        })!;
        child.StandardInput.Close();
        var output = await child.StandardOutput.ReadToEndAsync();
        await child.WaitForExitAsync();
        var response = request.CreateResponse(HttpStatusCode.OK);
        await response.WriteAsJsonAsync(new { child.ExitCode, Hooks = output.Trim() });
        return response;
    }

    /// <summary>Sends with a client that the project registers per invocation.</summary>
    [Function("Scoped")]
    public async Task<HttpResponseData> Scoped([HttpTrigger(AuthorizationLevel.Anonymous, "post", Route = "scoped")] HttpRequestData request, FunctionContext context)
    {
        var scoped = context.InstanceServices.GetRequiredKeyedService<ServiceBusClient>("scoped");
        await using var sender = scoped.CreateSender("scoped");
        await sender.SendMessageAsync(new ServiceBusMessage("scoped"));
        return request.CreateResponse(HttpStatusCode.NoContent);
    }

    // ASP.NET Core types need ConfigureFunctionsWebApplication.
    [Function("Echo")]
    public IActionResult Echo([HttpTrigger(AuthorizationLevel.Anonymous, "get", "put", Route = "echo/{*rest}")] HttpRequest request, string? rest) =>
        new ObjectResult(new { request.Method, rest, Query = request.QueryString.Value, Host = request.Host.Value, Path = request.Path.Value }) { StatusCode = 201 };

    [Function("Fail")]
    public HttpResponseData Fail([HttpTrigger(AuthorizationLevel.Anonymous, "get")] HttpRequestData request) =>
        throw new InvalidOperationException("invented failure");

    [Function("Cleanup")]
    [ServiceBusOutput("cleanup", Connection = "ServiceBus")]
    public string Cleanup([TimerTrigger("%CleanupSchedule%")] TimerInfo timer)
    {
        logger.LogInformation("Cleanup ran, past due: {PastDue}", timer.IsPastDue);
        log.Add("timer");
        return "cleanup requested";
    }

    [Function("Billing")]
    public void Billing([ServiceBusTrigger("%OrdersTopic%", "billing", Connection = "ServiceBus")] string body, FunctionContext context)
    {
        var data = context.BindingContext.BindingData;
        log.Add($"billing:{body}:{data["MessageId"]}:{data["DeliveryCount"]}");
    }

    [Function("Audit")]
    public async Task Audit(
        [ServiceBusTrigger("cleanup", Connection = "ServiceBus", AutoCompleteMessages = false)] ServiceBusReceivedMessage message,
        ServiceBusMessageActions actions)
    {
        log.Add($"audit:{message.Body}:{message.DeliveryCount}");
        if (message.DeliveryCount == 1) await actions.AbandonMessageAsync(message, new Dictionary<string, object> { ["attempt"] = 1 });
        else await actions.CompleteMessageAsync(message);
    }

    [Function("Inspect")]
    public void Inspect([ServiceBusTrigger("%OrdersTopic%", "inspect", Connection = "ServiceBus", IsBatched = true)] ServiceBusReceivedMessage[] messages)
    {
        foreach (var m in messages)
            log.Add($"inspect:{m.MessageId}:{m.To}:{m.CorrelationId}:{m.Subject}:{m.ApplicationProperties["region"]}:{m.ApplicationProperties["priority"]}:{m.ContentType}");
    }

    [Function("Poison")]
    public void Poison([ServiceBusTrigger("poison", Connection = "ServiceBus")] Order order)
    {
        log.Add($"poison:{order.Id}");
        throw new InvalidOperationException("invented poison message");
    }

    [Function("SendPoison")]
    public async Task<HttpResponseData> SendPoison([HttpTrigger(AuthorizationLevel.Anonymous, "post", Route = "poison")] HttpRequestData request)
    {
        await using var sender = client.CreateSender("poison");
        using var batch = await sender.CreateMessageBatchAsync();
        batch.TryAddMessage(new ServiceBusMessage("""{"id":"p1","quantity":1}"""));
        await sender.SendMessagesAsync(batch);
        return request.CreateResponse(HttpStatusCode.NoContent);
    }
}
