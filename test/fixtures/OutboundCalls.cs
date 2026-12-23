// Compiled against netstandard, like the guard. Makes the calls named on the command line ("kind url") and prints one line
// for each: the outcome and the name resolutions and connections that took place.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.Tracing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Threading;

sealed class NetworkProbe : EventListener {
 public int Started, Resolved;
 protected override void OnEventSourceCreated(EventSource source) {
  if (source.Name == "System.Net.NameResolution" || source.Name == "System.Net.Sockets")
   EnableEvents(source, EventLevel.Informational);
 }
 protected override void OnEventWritten(EventWrittenEventArgs entry) {
  // A refused call has a start event only.
  if (entry.EventName == "ResolutionStop") Interlocked.Increment(ref Resolved);
  if (entry.EventName == "ResolutionStop" || entry.EventName == "ConnectStop") Interlocked.Increment(ref Started);
 }
}

static class Program {
 static string Send(string kind, string url) {
  if (kind == "webrequest") {
   using (var response = WebRequest.Create(url).GetResponse())
   using (var reader = new StreamReader(response.GetResponseStream())) return reader.ReadToEnd();
  }
  if (kind == "websocket") {
   using (var socket = new ClientWebSocket())
    socket.ConnectAsync(new Uri(url), CancellationToken.None).GetAwaiter().GetResult();
   return "connected";
  }
  if (kind == "nopropagator") return NoPropagator(url, true, null);
  if (kind == "nochecks") return NoPropagator(url, false, null);
  if (kind == "ownproxy") return NoPropagator(url, true, new WebProxy(Environment.GetEnvironmentVariable("OWN_PROXY")));
  if (Sockets.TryGetValue(kind, out var call)) { call(new Uri(url)); return "done"; }
  using (var handler = new HttpClientHandler { UseProxy = kind != "noproxy" })
  using (var client = kind == "client" ? new HttpClient() : new HttpClient(handler)) {
   var sent = kind == "post" ? client.PostAsync(url, new StringContent("posted")) : client.GetAsync(url);
   return sent.GetAwaiter().GetResult().Content.ReadAsStringAsync().GetAwaiter().GetResult();
  }
 }

 // Calls below HttpClient, to the host and port of an address.
 static readonly Dictionary<string, Action<Uri>> Sockets = new Dictionary<string, Action<Uri>> {
  ["lookup"] = uri => Dns.GetHostAddresses(uri.Host),
  // Not awaited: the refusal must come before the lookup starts.
  ["lookupasync"] = uri => { Dns.GetHostAddressesAsync(uri.Host); },
  ["tcp"] = uri => { using (new TcpClient(uri.Host, uri.Port)) { } },
  ["tcpasync"] = uri => { using (var client = new TcpClient()) client.ConnectAsync(uri.Host, uri.Port).GetAwaiter().GetResult(); },
  ["address"] = uri => { using (var client = new TcpClient()) client.Connect(IPAddress.Parse(uri.Host), uri.Port); },
  ["udpname"] = uri => { using (var client = new UdpClient()) client.Send(new byte[1], 1, uri.Host, uri.Port); },
  ["udpconnect"] = uri => { using (new UdpClient(uri.Host, uri.Port)) { } },
  // To the address, without a connected socket.
  ["datagram"] = uri => { using (var client = new UdpClient()) client.Send(new byte[1], 1, new IPEndPoint(IPAddress.Parse(uri.Host), uri.Port)); },
  // A gathered write uses the native function that sends datagrams.
  ["gather"] = uri => {
   using (var client = new TcpClient(uri.Host, uri.Port)) {
    var part = new ArraySegment<byte>(new byte[1]);
    client.Client.Send(new List<ArraySegment<byte>> { part, part });
   }
  },
  ["program"] = uri => {
   var info = new ProcessStartInfo(Environment.GetEnvironmentVariable("PROGRAM"), "--version") { UseShellExecute = false, RedirectStandardOutput = true };
   info.Environment.Clear();
   using (var child = Process.Start(info)) { child.StandardOutput.ReadToEnd(); child.WaitForExit(); }
  },
  ["wait"] = uri => Reported(uri.Host),
 };

 // Until the guard's own report names the word, at most until the test runner gives up.
 static void Reported(string word) {
  while (!File.ReadAllText(Environment.GetEnvironmentVariable("PAQVILO_OUTBOUND_REPORT")).Contains(word)) Thread.Sleep(50);
 }

 [System.Runtime.InteropServices.DllImport("contoso_native")] static extern int Native();

 // new SocketsHttpHandler { ActivityHeadersPropagator = null, UseProxy = ..., Proxy = ... }, which netstandard does not name.
 static string NoPropagator(string url, bool useProxy, IWebProxy proxy) {
  var handler = (HttpMessageHandler)Activator.CreateInstance(typeof(HttpClient).Assembly.GetType("System.Net.Http.SocketsHttpHandler"));
  handler.GetType().GetProperty("ActivityHeadersPropagator").SetValue(handler, null);
  handler.GetType().GetProperty("UseProxy").SetValue(handler, useProxy);
  if (proxy != null) handler.GetType().GetProperty("Proxy").SetValue(handler, proxy);
  using (var client = new HttpClient(handler)) return client.GetStringAsync(url).GetAwaiter().GetResult();
 }

 static string Outcome(string kind, string url) {
  try { return Send(kind, url); }
  catch (Exception error) {
   while (error.InnerException != null) error = error.InnerException;
   return error.GetType().Name + ": " + error.Message;
  }
 }

 // "dotnet <this assembly> args", or any other program, with the environment of this process.
 static void Start(string program, string[] args) {
  var line = string.Join(" ", args.Select(arg => "\"" + arg + "\""));
  var info = new ProcessStartInfo(program, line) { UseShellExecute = false };
  using (var child = Process.Start(info)) child.WaitForExit();
 }

 static void Main(string[] args) {
  if (args[0] == "start") { Start(args[1], args.Skip(2).ToArray()); return; }
  if (args[0] == "serve") {
   // A companion service: report first, then answer readiness requests.
   var report = new StringWriter();
   Calls(args.Skip(2).ToArray(), report);
   File.WriteAllText(args[1], report.ToString());
   Serve();
  }
  Calls(args, Console.Out);
 }

 static void Calls(string[] args, TextWriter output) {
  output.WriteLine("hook " + (AppContext.GetData("Contoso.Hook") ?? "none"));
  using (var probe = new NetworkProbe())
   for (var index = 0; index < args.Length; index += 2) {
    probe.Started = probe.Resolved = 0;
    var outcome = Outcome(args[index], args[index + 1]);
    output.WriteLine(args[index] + " " + (probe.Started == 0 ? "silent" : probe.Resolved == 0 ? "network" : "resolved") + " " + outcome);
   }
 }

 static void Serve() {
  var listener = new TcpListener(IPAddress.Loopback, int.Parse(Environment.GetEnvironmentVariable("PORT")));
  listener.Start();
  var answer = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
  while (true)
   using (var client = listener.AcceptTcpClient())
   using (var stream = client.GetStream()) {
    stream.Read(new byte[4096], 0, 4096);
    stream.Write(answer, 0, answer.Length);
   }
 }
}
