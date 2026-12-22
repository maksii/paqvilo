// Runs inside a local Azure Functions worker before its Program.cs (DOTNET_STARTUP_HOOKS). It
// 1. ends the worker when the Functions host that started it is gone (the worker itself only closes its connection);
// 2. applies local service overrides after the project has registered its own services: a Service Bus client that reaches
//    the host's dispatcher or the runtime's local Service Bus endpoint, and the ConfigureLocalServices method of the
//    assembly the developer names.
// Compiled against the project's own assemblies; SERVICE_BUS and AZURE_CLIENTS name the SDKs it carries.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using System.Threading;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
#if SERVICE_BUS
using System.Buffers.Binary;
using System.Net;
using System.Net.Http;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Tasks;
using Azure.Messaging.ServiceBus;
#endif

internal static class StartupHook
{
    public static void Initialize()
    {
        LeaveChildProcesses();
        ExitWithHost();
        // Generic hosts announce themselves here before they are built; both HostBuilder and the application builders do.
        DiagnosticListener.AllListeners.Subscribe(new Observer<DiagnosticListener>(listener =>
        {
            if (listener.Name == "Microsoft.Extensions.Hosting")
                listener.Subscribe(new Observer<KeyValuePair<string, object>>(item =>
                {
                    if (item.Key == "HostBuilding") Paqvilo.Functions.LocalServices.Configure(item.Value);
                }));
        }));
    }

    // The hook is for the worker only: a .NET program that a function starts would end with its own standard input. Other
    // hooks, such as the outbound guard, stay for child processes.
    private static void LeaveChildProcesses()
    {
        const string Variable = "DOTNET_STARTUP_HOOKS";
        // Both as full paths: that also writes a short Windows name (CONTOS~1) out.
        var own = Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
        var others = (Environment.GetEnvironmentVariable(Variable) ?? "").Split(Path.PathSeparator)
            .Where(hook => hook.Length > 0 && !string.Equals(Path.GetFullPath(hook), own, StringComparison.OrdinalIgnoreCase));
        Environment.SetEnvironmentVariable(Variable, string.Join(Path.PathSeparator, others));
    }

    // The host holds the other end of standard input for as long as it lives, however it ends.
    private static void ExitWithHost()
    {
        var input = Console.OpenStandardInput();
        new Thread(() =>
        {
            var buffer = new byte[64];
            try
            {
                while (input.Read(buffer, 0, buffer.Length) > 0) { }
            }
            catch (IOException) { }
            // Shutdown handlers of the project get a moment; a handler that hangs does not keep the process.
            using var deadline = new Timer(_ => Process.GetCurrentProcess().Kill(), null, 10_000, Timeout.Infinite);
            Environment.Exit(0);
        }) { IsBackground = true, Name = "Paqvilo host watch" }.Start();
    }

    private sealed class Observer<T> : IObserver<T>
    {
        private readonly Action<T> next;
        public Observer(Action<T> next) => this.next = next;
        public void OnCompleted() { }
        public void OnError(Exception error) { }
        public void OnNext(T value) => next(value);
    }
}

namespace Paqvilo.Functions
{
    internal static class LocalServices
    {
        private const string Method = "ConfigureLocalServices";

        public static void Configure(object builder) => ((IHostBuilder)builder).ConfigureServices(services =>
        {
#if SERVICE_BUS
            var endpoint = Environment.GetEnvironmentVariable("PAQVILO_FUNCTIONS_SERVICE_BUS");
            // A connection string names an endpoint that speaks AMQP, which the SDK's own client reaches; else it is the host's.
            if (!string.IsNullOrEmpty(endpoint))
                UseLocalServiceBus(services, endpoint.StartsWith("Endpoint=", StringComparison.OrdinalIgnoreCase)
                    ? new ServiceBusClient(endpoint)
                    : new LocalServiceBusClient(endpoint));
#endif
            var overrides = Environment.GetEnvironmentVariable("PAQVILO_FUNCTIONS_SERVICES");
            if (!string.IsNullOrEmpty(overrides)) Apply(overrides, services);
        });

        private static void Apply(string file, IServiceCollection services)
        {
            // The override assembly can sit outside the project's output: its own folder supplies what the project lacks.
            AssemblyLoadContext.Default.Resolving += (context, name) =>
            {
                var candidate = Path.Combine(Path.GetDirectoryName(file), name.Name + ".dll");
                return File.Exists(candidate) ? context.LoadFromAssemblyPath(candidate) : null;
            };
            var methods = AssemblyLoadContext.Default.LoadFromAssemblyPath(file).GetTypes()
                .Select(type => type.GetMethod(Method, BindingFlags.Public | BindingFlags.Static, new[] { typeof(IServiceCollection) }))
                .Where(method => method != null)
                .ToArray();
            if (methods.Length == 0)
                throw new InvalidOperationException($"{Path.GetFileName(file)} has no public static {Method}(IServiceCollection) method.");
            foreach (var method in methods)
                method.Invoke(null, BindingFlags.DoNotWrapExceptions, null, new object[] { services }, null);
        }

#if SERVICE_BUS
        private static void UseLocalServiceBus(IServiceCollection services, ServiceBusClient client)
        {
            // Keyed registrations keep their key; senders the project registers come from the client that is resolved here.
            // One client serves them all, so it is a singleton: the end of a scope would dispose it for the others.
            for (var index = 0; index < services.Count; index++)
            {
                var service = services[index];
                if (service.ServiceType != typeof(ServiceBusClient)) continue;
                services[index] = service.IsKeyedService
                    ? new ServiceDescriptor(typeof(ServiceBusClient), service.ServiceKey, (_, _) => client, ServiceLifetime.Singleton)
                    : new ServiceDescriptor(typeof(ServiceBusClient), _ => client, ServiceLifetime.Singleton);
            }
#if AZURE_CLIENTS
            services.AddSingleton<Microsoft.Extensions.Azure.IAzureClientFactory<ServiceBusClient>>(new LocalClientFactory(client));
#endif
        }

#if AZURE_CLIENTS
        private sealed class LocalClientFactory : Microsoft.Extensions.Azure.IAzureClientFactory<ServiceBusClient>
        {
            private readonly ServiceBusClient client;
            public LocalClientFactory(ServiceBusClient client) => this.client = client;
            public ServiceBusClient CreateClient(string name) => client;
        }
#endif
#endif
    }

#if SERVICE_BUS
    /// <summary>A ServiceBusClient whose senders reach the local dispatcher. Functions receive through their triggers.</summary>
    internal sealed class LocalServiceBusClient : ServiceBusClient
    {
        private readonly HttpClient http;
        private const string NoReceivers =
            "The local Service Bus dispatcher delivers to Service Bus triggers only. Use an external broker for receivers and processors.";

        public LocalServiceBusClient(string endpoint) =>
            http = new HttpClient(new SocketsHttpHandler { UseProxy = false })
            {
                BaseAddress = new Uri(endpoint),
                DefaultRequestVersion = HttpVersion.Version20,
                DefaultVersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Timeout = Timeout.InfiniteTimeSpan,
            };

        public override string FullyQualifiedNamespace => "local";
        public override bool IsClosed => false;
        public override ServiceBusSender CreateSender(string queueOrTopicName) => new LocalServiceBusSender(this, queueOrTopicName);
        public override ServiceBusSender CreateSender(string queueOrTopicName, ServiceBusSenderOptions options) => CreateSender(queueOrTopicName);
        public override ServiceBusReceiver CreateReceiver(string queueName) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusReceiver CreateReceiver(string queueName, ServiceBusReceiverOptions options) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusReceiver CreateReceiver(string topicName, string subscriptionName) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusReceiver CreateReceiver(string topicName, string subscriptionName, ServiceBusReceiverOptions options) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusProcessor CreateProcessor(string queueName) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusProcessor CreateProcessor(string queueName, ServiceBusProcessorOptions options) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusProcessor CreateProcessor(string topicName, string subscriptionName) => throw new NotSupportedException(NoReceivers);
        public override ServiceBusProcessor CreateProcessor(string topicName, string subscriptionName, ServiceBusProcessorOptions options) => throw new NotSupportedException(NoReceivers);
        public override ValueTask DisposeAsync() => ValueTask.CompletedTask;

        /// <summary>Sends length-prefixed AMQP messages, or sequence numbers to cancel, and returns the sequence numbers.</summary>
        internal async Task<IReadOnlyList<long>> CallAsync(string action, string entity, byte[] body, CancellationToken token)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, action) { Content = new ByteArrayContent(body) };
            request.Headers.Add("x-entity", Uri.EscapeDataString(entity));
            request.Version = HttpVersion.Version20;
            request.VersionPolicy = HttpVersionPolicy.RequestVersionExact;
            using var response = await http.SendAsync(request, token).ConfigureAwait(false);
            var text = await response.Content.ReadAsStringAsync(token).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
                throw new ServiceBusException(text, action == "cancel" ? ServiceBusFailureReason.MessageNotFound : ServiceBusFailureReason.GeneralError, entity);
            return JsonSerializer.Deserialize<long[]>(text);
        }
    }

    internal sealed class LocalServiceBusSender : ServiceBusSender
    {
        private readonly LocalServiceBusClient client;
        private readonly string entity;
        private readonly ConditionalWeakTable<ServiceBusMessageBatch, List<ServiceBusMessage>> batches = new();
        private bool closed;

        public LocalServiceBusSender(LocalServiceBusClient client, string entity) => (this.client, this.entity) = (client, entity);

        public override string FullyQualifiedNamespace => client.FullyQualifiedNamespace;
        public override string EntityPath => entity;
        public override bool IsClosed => closed;

        private Task<IReadOnlyList<long>> SendAsync(IEnumerable<ServiceBusMessage> messages, CancellationToken token)
        {
            if (closed) throw new ObjectDisposedException(nameof(ServiceBusSender));
            using var body = new MemoryStream();
            var length = new byte[4];
            foreach (var message in messages)
            {
                var bytes = message.GetRawAmqpMessage().ToBytes().ToArray();
                BinaryPrimitives.WriteInt32BigEndian(length, bytes.Length);
                body.Write(length);
                body.Write(bytes);
            }
            return client.CallAsync("send", entity, body.ToArray(), token);
        }

        public override Task SendMessageAsync(ServiceBusMessage message, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(message);
            return SendAsync(new[] { message }, cancellationToken);
        }

        public override Task SendMessagesAsync(IEnumerable<ServiceBusMessage> messages, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(messages);
            return SendAsync(messages, cancellationToken);
        }

        public override Task SendMessagesAsync(ServiceBusMessageBatch messageBatch, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(messageBatch);
            if (!batches.TryGetValue(messageBatch, out var messages))
                throw new InvalidOperationException("The message batch was created by another sender.");
            return SendAsync(messages, cancellationToken);
        }

        public override ValueTask<ServiceBusMessageBatch> CreateMessageBatchAsync(CancellationToken cancellationToken = default) =>
            CreateMessageBatchAsync(null, cancellationToken);

        public override ValueTask<ServiceBusMessageBatch> CreateMessageBatchAsync(CreateMessageBatchOptions options, CancellationToken cancellationToken = default)
        {
            // The Standard tier's limit, unless the caller sets a smaller one.
            var limit = options?.MaxSizeInBytes ?? 256 * 1024;
            var store = new List<ServiceBusMessage>();
            long size = 0;
            var batch = ServiceBusModelFactory.ServiceBusMessageBatch(limit, store, new CreateMessageBatchOptions { MaxSizeInBytes = limit }, message =>
            {
                var next = message.GetRawAmqpMessage().ToBytes().ToMemory().Length;
                if (size + next > limit) return false;
                size += next;
                return true;
            });
            batches.Add(batch, store);
            return new ValueTask<ServiceBusMessageBatch>(batch);
        }

        public override async Task<long> ScheduleMessageAsync(ServiceBusMessage message, DateTimeOffset scheduledEnqueueTime, CancellationToken cancellationToken = default) =>
            (await ScheduleMessagesAsync(new[] { message }, scheduledEnqueueTime, cancellationToken).ConfigureAwait(false))[0];

        public override Task<IReadOnlyList<long>> ScheduleMessagesAsync(IEnumerable<ServiceBusMessage> messages, DateTimeOffset scheduledEnqueueTime, CancellationToken cancellationToken = default)
        {
            var scheduled = messages.ToArray();
            foreach (var message in scheduled) message.ScheduledEnqueueTime = scheduledEnqueueTime;
            return SendAsync(scheduled, cancellationToken);
        }

        public override Task CancelScheduledMessageAsync(long sequenceNumber, CancellationToken cancellationToken = default) =>
            CancelScheduledMessagesAsync(new[] { sequenceNumber }, cancellationToken);

        public override Task CancelScheduledMessagesAsync(IEnumerable<long> sequenceNumbers, CancellationToken cancellationToken = default) =>
            client.CallAsync("cancel", entity, JsonSerializer.SerializeToUtf8Bytes(sequenceNumbers.ToArray()), cancellationToken);

        public override Task CloseAsync(CancellationToken cancellationToken = default)
        {
            closed = true;
            return Task.CompletedTask;
        }

        public override ValueTask DisposeAsync()
        {
            closed = true;
            return ValueTask.CompletedTask;
        }
    }
#endif
}
