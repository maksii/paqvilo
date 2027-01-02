// The second mode of the gate: ServiceClient(connectionString), written as for a real organization, in a companion
// service of Mirage. Env: SIM_CONNECTION (the connection string), SIM_REPORT (the file that receives the result), PORT.
// It answers on PORT once the report is written.
using System.Collections.Concurrent;
using System.Diagnostics.Tracing;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using Microsoft.Crm.Sdk.Messages;
using Microsoft.PowerPlatform.Dataverse.Client;
using Microsoft.Xrm.Sdk;
using Microsoft.Xrm.Sdk.Query;

static class ConnectionString
{
    public static int Run(string connection)
    {
        using var network = new Network();
        var passes = new[] { Pass(connection, false), Pass(connection, true) };
        var report = JsonSerializer.Serialize(new { passes, network = network.Targets.Keys.Order() });
        File.WriteAllText(Environment.GetEnvironmentVariable("SIM_REPORT")!, report);

        // Not HttpListener, which needs an address reservation on Windows.
        var listener = new TcpListener(IPAddress.Loopback, int.Parse(Environment.GetEnvironmentVariable("PORT")!));
        listener.Start();
        while (true)
        {
            using var caller = listener.AcceptTcpClient();
            using var stream = caller.GetStream();
            using var reader = new StreamReader(stream);
            while (!string.IsNullOrEmpty(reader.ReadLine())) { }
            stream.Write("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"u8);
        }
    }

    static object Pass(string connection, bool useWebApi)
    {
        try
        {
            using var client = new ServiceClient(connection) { UseWebApi = useWebApi };
            if (!client.IsReady) return new { error = client.LastError };
            var who = (WhoAmIResponse)client.Execute(new WhoAmIRequest());
            var id = client.Create(new Entity("account") { ["name"] = "Contoso" });
            var name = client.Retrieve("account", id, new ColumnSet("name")).GetAttributeValue<string>("name");
            client.Delete("account", id);
            var query = new QueryExpression("account") { ColumnSet = new ColumnSet("name") };
            return new { organization = who.OrganizationId, user = who.UserId, name, left = client.RetrieveMultiple(query).Entities.Count };
        }
        catch (Exception error)
        {
            return new { error = error.ToString() };
        }
    }

    // What the process resolves and connects to, as the runtime itself reports it before it does so.
    sealed class Network : EventListener
    {
        // Created with the listener's base class, which reports sources before the constructor of this class runs.
        static readonly ConcurrentDictionary<string, bool> Seen = new();
        public ConcurrentDictionary<string, bool> Targets => Seen;

        protected override void OnEventSourceCreated(EventSource source)
        {
            if (source.Name is "System.Net.NameResolution" or "System.Net.Sockets") EnableEvents(source, EventLevel.Informational);
        }

        protected override void OnEventWritten(EventWrittenEventArgs entry)
        {
            if (entry.EventName is not ("ResolutionStart" or "ConnectStart")) return;
            Seen[Target((string)entry.Payload![0]!)] = true;
        }

        // A name, or SocketAddress.ToString(): "InterNetwork:16:{port,port,address...}", with IPv4 as an IPv6 address on a dual socket.
        static string Target(string text)
        {
            if (!text.StartsWith("InterNetwork")) return text;
            var bytes = text[(text.IndexOf('{') + 1)..].TrimEnd('}').Split(',').Select(byte.Parse).ToArray();
            var address = new IPAddress(text.StartsWith("InterNetworkV6") ? bytes[6..22] : bytes[2..6]);
            return new IPEndPoint(address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address, bytes[0] * 256 + bytes[1]).ToString();
        }
    }
}
