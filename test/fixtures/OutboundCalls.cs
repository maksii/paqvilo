// Compiled against netstandard, like the guard. Makes the calls named on the command line ("kind url") and prints one line
// for each: the outcome and the name resolutions and connections it started.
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
  if (entry.EventName == "ResolutionStart") Interlocked.Increment(ref Resolved);
  if (entry.EventName == "ResolutionStart" || entry.EventName == "ConnectStart") Interlocked.Increment(ref Started);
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
  if (kind == "nopropagator") return NoPropagator(url);
  using (var handler = new HttpClientHandler { UseProxy = kind != "noproxy" })
  using (var client = kind == "client" ? new HttpClient() : new HttpClient(handler)) {
   var call = kind == "post" ? client.PostAsync(url, new StringContent("posted")) : client.GetAsync(url);
   return call.GetAwaiter().GetResult().Content.ReadAsStringAsync().GetAwaiter().GetResult();
  }
 }

 // new SocketsHttpHandler { ActivityHeadersPropagator = null }, which netstandard does not name.
 static string NoPropagator(string url) {
  var handler = (HttpMessageHandler)Activator.CreateInstance(typeof(HttpClient).Assembly.GetType("System.Net.Http.SocketsHttpHandler"));
  handler.GetType().GetProperty("ActivityHeadersPropagator").SetValue(handler, null);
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
