using System.Collections.Concurrent;
using Microsoft.Azure.Functions.Worker;
using Microsoft.Azure.Functions.Worker.Middleware;

namespace Contoso.Orders;

public interface IClock
{
    string Today { get; }
}

public sealed class SystemClock : IClock
{
    public string Today => DateTime.UtcNow.ToString("yyyy-MM-dd");
}

/// <summary>What the functions handled, in order, for the gate to read back.</summary>
public sealed class OrderLog
{
    private readonly ConcurrentQueue<string> entries = new();
    private int invocations;
    public int Invocations => invocations;
    public string[] Entries => entries.ToArray();
    public void Add(string entry) => entries.Enqueue(entry);
    public void Count() => Interlocked.Increment(ref invocations);
}

/// <summary>Proves that the project's own middleware runs.</summary>
public sealed class InvocationCounter(OrderLog log) : IFunctionsWorkerMiddleware
{
    public Task Invoke(FunctionContext context, FunctionExecutionDelegate next)
    {
        log.Count();
        return next(context);
    }
}
