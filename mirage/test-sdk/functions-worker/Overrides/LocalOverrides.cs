using Contoso.Orders;
using Microsoft.Extensions.DependencyInjection;

namespace Contoso.Overrides;

public static class LocalOverrides
{
    public static void ConfigureLocalServices(IServiceCollection services) => services.AddSingleton<IClock, FixedClock>();
}

public sealed class FixedClock : IClock
{
    public string Today => "2001-02-03";
}
