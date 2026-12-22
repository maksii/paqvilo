// A .NET startup hook (DOTNET_STARTUP_HOOKS): HttpClient, HttpWebRequest and ClientWebSocket of the process may only reach
// loopback, after the rewrites of PAQVILO_OUTBOUND_REWRITES. outbound-guard.mjs compiles it against netstandard, so one
// build loads on every .NET version with startup hooks; newer types are therefore reached through reflection.
using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Reflection;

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

 // No inherited system proxy. It is also the only check for a SocketsHttpHandler without an ActivityHeadersPropagator, which
 // sends no request-start event. Such a handler ignores an exception from here and connects directly, so it gets a proxy
 // address where nothing listens instead: the request ends without a name resolution. .NET has no such hook for a handler
 // that also sets UseProxy = false; that one is not guarded.
 sealed class LoopbackProxy:IWebProxy {
  static readonly Uri Nowhere=new Uri("http://127.0.0.1:1/");
  public ICredentials Credentials{get;set;}
  public bool IsBypassed(Uri request){return IsLoopback(request);}
  public Uri GetProxy(Uri request) {
   if(IsLoopback(request))return request;
   // The error of the request names only the proxy address.
   Console.Error.WriteLine(Refusal(request));
   return Nowhere;
  }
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
