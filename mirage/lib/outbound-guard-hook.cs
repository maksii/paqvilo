// A .NET startup hook (DOTNET_STARTUP_HOOKS): the process may only reach loopback. HttpClient, HttpWebRequest and
// ClientWebSocket follow the rewrites of PAQVILO_OUTBOUND_REWRITES first; below them, name resolutions and connections of
// every socket are checked. outbound-guard.mjs compiles it against netstandard, so one build loads on every .NET version
// with startup hooks; newer types are therefore reached through reflection.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.Tracing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;

internal class StartupHook {
 public static void Initialize() {
  OutboundGuard.Install();
 }
}

internal static class OutboundGuard {
 static readonly List<KeyValuePair<string,string>> Rewrites=new List<KeyValuePair<string,string>>();

 public static void Install() {
  // URL prefixes hold no spaces: "from to from to".
  var parts=(Environment.GetEnvironmentVariable("PAQVILO_OUTBOUND_REWRITES")??"").Split(new[]{' '},StringSplitOptions.RemoveEmptyEntries);
  for(int i=0;i+1<parts.Length;i+=2)Rewrites.Add(new KeyValuePair<string,string>(parts[i],parts[i+1]));
  // The request-start event is sent only while activity propagation is on; an inherited opt-out must not end the guard.
  AppContext.SetSwitch("System.Net.Http.EnableActivityPropagation",true);
  NetworkListener.Install();
  UncheckedCalls.Install();
  var proxy=new LoopbackProxy();
  Required(typeof(HttpClient).GetProperty("DefaultProxy",BindingFlags.Public|BindingFlags.Static),"HttpClient.DefaultProxy").SetValue(null,proxy);
  WebRequest.DefaultWebProxy=proxy;
  var listeners=Required(Type.GetType("System.Diagnostics.DiagnosticListener, System.Diagnostics.DiagnosticSource"),"DiagnosticListener");
  var all=Required(listeners.GetProperty("AllListeners",BindingFlags.Public|BindingFlags.Static),"DiagnosticListener.AllListeners").GetValue(null);
  // IObserver is contravariant, so an observer of objects receives the listeners.
  Required(typeof(IObservable<>).MakeGenericType(listeners).GetMethod("Subscribe"),"Subscribe").Invoke(all,new object[]{new ListenerObserver()});
 }

 // A runtime without one of these cannot be guarded, so the process must not start.
 static T Required<T>(T member,string name) where T:class {
  if(member==null)throw new NotSupportedException("The outbound guard of this companion service needs "+name+", which this .NET runtime does not have.");
  return member;
 }

 public static Uri Destination(Uri request) {
  OutgoingRequest.Checked();
  var destination=request;
  foreach(var rule in Rewrites)if(request.AbsoluteUri.StartsWith(rule.Key,StringComparison.Ordinal)){
   destination=new Uri(rule.Value+request.AbsoluteUri.Substring(rule.Key.Length),UriKind.Absolute);
   break;
  }
  if(IsLoopback(destination))return destination;
  throw new InvalidOperationException(Refusal(request));
 }

 static string Refusal(Uri request) {
  return "Companion service HTTP permits loopback only (outbound: loopback-only). Refused "+request.Scheme+"://"+request.Authority+request.AbsolutePath;
 }

 // By name only: nothing is resolved.
 static bool IsLoopback(Uri uri) {
  return uri.Host=="localhost"||uri.Host=="[::1]"||
   (uri.HostNameType==UriHostNameType.IPv4&&uri.Host.StartsWith("127.",StringComparison.Ordinal));
 }

 static string ConnectionRefusal(string target) {
  return "Companion service connections permit loopback only (outbound: loopback-only). Refused "+target;
 }

 // No inherited system proxy. A SocketsHttpHandler without an ActivityHeadersPropagator sends no request-start event; it
 // connects directly and NetworkListener refuses the name. Without that listener it gets a proxy address where nothing
 // listens, so that no name is resolved.
 sealed class LoopbackProxy:IWebProxy {
  static readonly Uri Nowhere=new Uri("http://127.0.0.1:1/");
  public ICredentials Credentials{get;set;}
  public bool IsBypassed(Uri request){return NetworkListener.Refuses||IsLoopback(request);}
  public Uri GetProxy(Uri request) {
   if(IsBypassed(request))return request;
   // The error of the request names only the proxy address.
   Console.Error.WriteLine(Refusal(request));
   return Nowhere;
  }
 }

 // Calls that this process cannot refuse go to the file that Mirage reads for its diagnostics. Standard error is only for a
 // process without that file: MSBuild takes each line that a compiler writes there for a build error.
 static readonly HashSet<string> Reported=new HashSet<string>();
 static void Report(string text) {
  lock(Reported)if(!Reported.Add(text))return;
  var file=Environment.GetEnvironmentVariable("PAQVILO_OUTBOUND_REPORT");
  if(string.IsNullOrEmpty(file)){Console.Error.WriteLine("Not blocked by outbound: loopback-only: "+text);return;}
  var line=System.Text.Encoding.UTF8.GetBytes(text+"\n");
  // Appending is a seek and a write in .NET, so two processes of one build would overwrite each other: one writes at a
  // time. On Unix only FileShare.None locks other writers out; on Windows Mirage must still be able to read.
  var share=RuntimeInformation.IsOSPlatform(OSPlatform.Windows)?FileShare.Read|FileShare.Delete:FileShare.None;
  for(var attempt=0;attempt<ReportAttempts;attempt++)
   try {
    using(var stream=new FileStream(file,FileMode.Append,FileAccess.Write,share))stream.Write(line,0,line.Length);
    return;
   } catch(Exception error) when(error is DirectoryNotFoundException||error is UnauthorizedAccessException) {
    return; // The runtime that reads it has ended.
   } catch(IOException) {
    Thread.Sleep(ReportPauseMs);
   }
 }
 const int ReportAttempts=100,ReportPauseMs=10;

 // The request that this asynchronous flow sends, until RequestObserver has checked it. A handler without that check can
 // still reach a proxy that its code names; such a request is refused when it is about to be written.
 sealed class OutgoingRequest {
  static readonly AsyncLocal<OutgoingRequest> Current=new AsyncLocal<OutgoingRequest>();
  Uri unchecked_;
  public static void Start(Uri uri){Current.Value=new OutgoingRequest{unchecked_=uri};}
  public static void Redirect(Uri uri){if(Current.Value!=null)Current.Value.unchecked_=uri;}
  public static void Checked(){if(Current.Value!=null)Current.Value.unchecked_=null;}
  public static void Write() {
   var uri=Current.Value?.unchecked_;
   if(uri!=null&&!IsLoopback(uri))throw new InvalidOperationException(Refusal(uri));
  }
 }

 // The runtime raises these events on the calling thread before it resolves a name, connects or writes a request. An event
 // source passes on the exception of a listener only with the setting ThrowOnEventWriteErrors, which has no public setter.
 sealed class NetworkListener:EventListener {
  static readonly FieldInfo Settings=typeof(EventSource).GetField("m_config",BindingFlags.Instance|BindingFlags.NonPublic);
  static NetworkListener instance;
  static readonly string[] OwnNames={"localhost",Environment.MachineName,Dns.GetHostName()};
  public static bool Refuses{get;private set;}
  public static void Install() {
   if(AppContext.TryGetSwitch("System.Diagnostics.Tracing.EventSource.IsSupported",out var supported)&&!supported) {
    Report("this process switches off EventSource, so only its HTTP clients are checked");
    return;
   }
   Refuses=Settings?.FieldType==typeof(EventSourceSettings);
   CheckNamesFirst();
   instance=new NetworkListener();
  }
  // On Windows the runtime starts an asynchronous lookup before it raises the event, so a refused name would still be sent.
  // Told that Windows has no such function, it raises the event first and looks up on the thread pool, as on Unix.
  static void CheckNamesFirst() {
   if(!RuntimeInformation.IsOSPlatform(OSPlatform.Windows))return;
   var supported=Type.GetType("System.Net.NameResolutionPal, System.Net.NameResolution")?.GetField("s_getAddrInfoExSupported",BindingFlags.Static|BindingFlags.NonPublic);
   if(supported?.FieldType==typeof(int))supported.SetValue(null,-1);
   else if(supported?.FieldType.IsEnum==true)supported.SetValue(null,Enum.ToObject(supported.FieldType,-1));
   else Report("asynchronous lookups send a name before it is refused");
  }
  protected override void OnEventSourceCreated(EventSource source) {
   if(source.Name!="System.Net.NameResolution"&&source.Name!="System.Net.Sockets"&&source.Name!="System.Net.Http")return;
   if(Refuses)Settings.SetValue(source,source.Settings|EventSourceSettings.ThrowOnEventWriteErrors);
   // The counter shows datagrams that UncheckedCalls has missed because the native function was already in use.
   EnableEvents(source,EventLevel.Informational,EventKeywords.None,new Dictionary<string,string>{{"EventCounterIntervalSec","1"}});
  }
  protected override void OnEventWritten(EventWrittenEventArgs entry) {
   var first=entry.Payload!=null&&entry.Payload.Count>0?entry.Payload[0] as string:null;
   switch(entry.EventName) {
    case "ResolutionStart":if(!IsLocalName(first))Refuse(first);break;
    case "ConnectStart":var address=Address(first);if(address!=null)Refuse(address);break;
    case "RequestStart":OutgoingRequest.Start(RequestUri(entry.Payload));break;
    case "Redirect":OutgoingRequest.Redirect(new Uri(first));break;
    case "RequestHeadersStart":OutgoingRequest.Write();break;
    case "EventCounters":
     var counter=entry.Payload[0] as IDictionary<string,object>;
     if(counter!=null&&"datagrams-sent".Equals(counter["Name"])&&counter.TryGetValue("Mean",out var sent)&&Convert.ToDouble(sent)>0)ReportDatagrams(null);
     break;
   }
  }
  static void Refuse(string target) {
   if(!Refuses){Report("connection to "+target);return;}
   // The caller gets this error inside an EventSourceException, whose own message says nothing about it.
   Console.Error.WriteLine(ConnectionRefusal(target));
   throw new InvalidOperationException(ConnectionRefusal(target));
  }
  static Uri RequestUri(IList<object> payload) {
   var host=(string)payload[1];
   return new Uri(payload[0]+"://"+(host.Contains(":")?"["+host+"]":host)+":"+payload[2]+((string)payload[3]).Split('?')[0]);
  }
  // An empty name asks for the name of this machine.
  static bool IsLocalName(string name) {
   if(string.IsNullOrEmpty(name)||OwnNames.Contains(name,StringComparer.OrdinalIgnoreCase))return true;
   return IPAddress.TryParse(name,out var address)&&IPAddress.IsLoopback(address);
  }
  // SocketAddress.ToString(): "InterNetwork:16:{port,port,address...}". Null for loopback and for sockets that are no IP.
  static string Address(string text) {
   var parts=text.Split(new[]{':'},3);
   var v6=parts[0]=="InterNetworkV6";
   if(!v6&&parts[0]!="InterNetwork")return null;
   var bytes=parts[2].Trim('{','}').Split(',').Select(byte.Parse).ToArray();
   var address=new IPAddress(v6?bytes.Skip(6).Take(16).ToArray():bytes.Skip(2).Take(4).ToArray());
   if(address.IsIPv4MappedToIPv6)address=address.MapToIPv4();
   return IPAddress.IsLoopback(address)?null:new IPEndPoint(address,bytes[0]*256+bytes[1]).ToString();
  }
 }

 // Native functions of the framework that send without an event. The runtime asks for the library at the first call of such a
 // function, on the thread that calls it, so the stack names the code that does it; the address stays unknown.
 static class UncheckedCalls {
  public static void Install() {
   AppDomain.CurrentDomain.AssemblyLoad+=(_,loaded)=>Watch(loaded.LoadedAssembly);
   foreach(var assembly in AppDomain.CurrentDomain.GetAssemblies())Watch(assembly);
  }
  static void Watch(Assembly assembly) {
   var name=assembly.GetName().Name;
   if(name=="System.Net.Sockets"||name=="System.Diagnostics.Process"||name=="System.Net.Ping") {
    var resolver=Type.GetType("System.Runtime.InteropServices.DllImportResolver");
    var set=Type.GetType("System.Runtime.InteropServices.NativeLibrary")?.GetMethod("SetDllImportResolver");
    if(resolver==null||set==null)return;
    set.Invoke(null,new object[]{assembly,Delegate.CreateDelegate(resolver,typeof(UncheckedCalls).GetMethod("Resolve",BindingFlags.Static|BindingFlags.NonPublic))});
   } else if(!IsFramework(assembly)&&!assembly.IsDynamic&&assembly.Location.Length>0)ReportNativeCode(assembly.Location,name);
  }
  // The folder of all shared frameworks; null when the program brings its own.
  static readonly string Shared=SharedFrameworks();
  static string SharedFrameworks() {
   var version=Path.GetDirectoryName(typeof(object).Assembly.Location);
   var shared=Path.GetDirectoryName(Path.GetDirectoryName(version));
   return Path.GetFileName(shared)=="shared"?shared+Path.DirectorySeparatorChar:null;
  }
  static bool IsFramework(Assembly assembly) {
   if(Shared!=null&&assembly.Location.Length>0)return assembly.Location.StartsWith(Shared,StringComparison.OrdinalIgnoreCase);
   return new[]{"System.","Microsoft.AspNetCore.","Microsoft.Extensions."}.Any(prefix=>assembly.GetName().Name.StartsWith(prefix,StringComparison.Ordinal));
  }

  // Libraries of the operating system that packages use for other things than connections.
  static readonly Regex Harmless=new Regex(@"^(?:kernel32|kernelbase|ntdll|advapi32|user32|gdi32|shell32|ole32|oleaut32|crypt32|bcrypt|ncrypt|psapi|dbghelp|version|userenv|api-ms-win-.*|libc|libSystem|libSystem\.Native|QCall)(?:\.dll|\.dylib|\.so[.\d]*)?$",RegexOptions.IgnoreCase|RegexOptions.CultureInvariant);
  static void ReportNativeCode(string file,string name) {
   try {
    var libraries=NativeLibraries(file).Where(library=>!Harmless.IsMatch(library)).Distinct().ToArray();
    if(libraries.Length>0)Report(name+" can call native code ("+string.Join(", ",libraries)+"), whose connections are not checked");
   } catch(Exception error) when(error is IOException||error is UnauthorizedAccessException||error is TargetInvocationException||error is NullReferenceException) {
    Report(name+" could not be searched for native code");
   }
  }
  // The names of the DllImport attributes, from the metadata (System.Reflection.Metadata, which netstandard does not name).
  static IEnumerable<string> NativeLibraries(string file) {
   const string Metadata="System.Reflection.Metadata.";
   Func<string,Type> type=name=>Type.GetType(name+", System.Reflection.Metadata");
   Func<string,string,object[],object> call=(owner,method,arguments)=>type(owner).GetMethods().First(item=>item.Name==method&&item.GetParameters().Length==arguments.Length).Invoke(null,arguments);
   using(var stream=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
   using(var image=(IDisposable)Activator.CreateInstance(type("System.Reflection.PortableExecutable.PEReader"),stream)) {
    var reader=call(Metadata+"PEReaderExtensions","GetMetadataReader",new object[]{image});
    var table=Enum.Parse(type(Metadata+"Ecma335.TableIndex"),"ModuleRef");
    var count=(int)call(Metadata+"Ecma335.MetadataReaderExtensions","GetTableRowCount",new[]{reader,table});
    for(var row=1;row<=count;row++) {
     var handle=call(Metadata+"Ecma335.MetadataTokens","ModuleReferenceHandle",new object[]{row});
     var module=reader.GetType().GetMethod("GetModuleReference").Invoke(reader,new[]{handle});
     var text=module.GetType().GetProperty("Name").GetValue(module);
     yield return (string)reader.GetType().GetMethod("GetString",new[]{text.GetType()}).Invoke(reader,new[]{text});
    }
   }
  }

  // Always the default library.
  static IntPtr Resolve(string library,Assembly assembly,DllImportSearchPath? path) {
   var frames=(new StackTrace().GetFrames()??new StackFrame[0]).Select(frame=>frame.GetMethod()).Where(method=>method?.DeclaringType!=null).ToArray();
   var called=frames.Where(method=>method.DeclaringType.Assembly==assembly).ToArray();
   var caller=frames.Select(method=>method.DeclaringType.Assembly).FirstOrDefault(item=>!IsFramework(item)&&item!=typeof(UncheckedCalls).Assembly)?.GetName().Name??"a library";
   if(called.Any(method=>method.DeclaringType.Name=="Process"&&method.Name=="Start"))
    Report(caller+" starts other programs. Only Node.js and .NET programs that get the environment of this process are guarded");
   else if(called.Any(method=>method.DeclaringType.Name=="Ping"&&method.Name.StartsWith("Send",StringComparison.Ordinal)))Report(caller+" sends pings");
   else if(called.Any(method=>method.DeclaringType==typeof(Socket)&&method.Name.StartsWith("SendTo",StringComparison.Ordinal)))ReportDatagrams(caller);
   return IntPtr.Zero;
  }
 }
 static int datagramsReported;
 static void ReportDatagrams(string sender) {
  if(Interlocked.Exchange(ref datagramsReported,1)==0)Report((sender??"a library")+" sends datagrams. Their address is checked only when it is a name or when the socket is connected");
 }

 sealed class ListenerObserver:IObserver<object> {
  public void OnNext(object listener) {
   if((string)listener.GetType().GetProperty("Name").GetValue(listener)!="HttpHandlerDiagnosticListener")return;
   ((IObservable<KeyValuePair<string,object>>)listener).Subscribe(new RequestObserver());
  }
  public void OnCompleted(){}
  public void OnError(Exception error){}
 }

 // SocketsHttpHandler reports every request, automatic redirects included, before it resolves a name or connects.
 sealed class RequestObserver:IObserver<KeyValuePair<string,object>> {
  public void OnNext(KeyValuePair<string,object> entry) {
   if(entry.Key!="System.Net.Http.HttpRequestOut.Start")return;
   var request=(HttpRequestMessage)entry.Value.GetType().GetProperty("Request").GetValue(entry.Value);
   request.RequestUri=Destination(request.RequestUri);
  }
  public void OnCompleted(){}
  public void OnError(Exception error){}
 }
}
