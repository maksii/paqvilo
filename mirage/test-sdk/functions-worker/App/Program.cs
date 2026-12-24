// An invented isolated-worker project. ORDERS_STYLE selects one of the two supported Program.cs styles, or a failing one.
using Azure.Messaging.ServiceBus;
using Contoso.Orders;
using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

static void AddOrders(IServiceCollection services)
{
    services.AddSingleton<OrderLog>();
    services.AddSingleton<IClock, SystemClock>();
    services.AddSingleton(_ => new ServiceBusClient(Environment.GetEnvironmentVariable("ServiceBus")));
    services.AddSingleton(provider => provider.GetRequiredService<ServiceBusClient>()
        .CreateSender(Environment.GetEnvironmentVariable("OrdersTopic")));
    services.AddKeyedScoped("scoped", (_, _) => new ServiceBusClient(Environment.GetEnvironmentVariable("ServiceBus")));
}

// As the program that the function Child starts: which startup hooks it inherits, and an exit code of its own.
if (args is ["child"])
{
    Console.WriteLine(Environment.GetEnvironmentVariable("DOTNET_STARTUP_HOOKS"));
    return 5;
}

var style = Environment.GetEnvironmentVariable("ORDERS_STYLE");
if (style == "broken") throw new InvalidOperationException("invented configuration error");

if (style == "hostbuilder")
{
    var host = new HostBuilder()
        .ConfigureFunctionsWorkerDefaults(worker => worker.UseMiddleware<InvocationCounter>())
        .ConfigureServices(AddOrders)
        .Build();
    host.Run();
}
else
{
    var builder = FunctionsApplication.CreateBuilder(args);
    builder.ConfigureFunctionsWebApplication();
    builder.UseMiddleware<InvocationCounter>();
    AddOrders(builder.Services);
    builder.Build().Run();
}
return 0;
