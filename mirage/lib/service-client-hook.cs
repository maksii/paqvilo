// A .NET startup hook (DOTNET_STARTUP_HOOKS): ServiceClient of Microsoft.PowerPlatform.Dataverse.Client connects to the
// local Dataverse API with an ordinary connection string. The local API listens on http and on any port; the client
// 1. signs in only at an https authority, which it takes from the 401 answer of the organization: the answer names
//    https here, and requests to that address go to the local authority over http;
// 2. asks login.microsoftonline.com whether it knows the authority: the local authority answers that question;
// 3. drops the port from its Web API requests: they get the port of the API back.
// Every other request stays as it is. service-client.mjs compiles it against netstandard, so one build loads on every
// .NET version with startup hooks; newer types are therefore reached through reflection.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Text.RegularExpressions;

internal class StartupHook {
 public static void Initialize() {
  ServiceClientBridge.Install();
 }
}

internal static class ServiceClientBridge {
 const string Challenge="WWW-Authenticate";
 static readonly Regex Authority=new Regex("(?<=\\bauthorization_uri=\"?)http://[^\\s,\"]+",RegexOptions.IgnoreCase|RegexOptions.CultureInvariant);
 static Uri api;
 // The authorities that the API has named: the port of the https address given to the client, and the http port behind it.
 static readonly ConcurrentDictionary<int,int> Authorities=new ConcurrentDictionary<int,int>();

 public static void Install() {
  if(!Uri.TryCreate(Environment.GetEnvironmentVariable("PAQVILO_SERVICE_CLIENT_ORIGIN"),UriKind.Absolute,out api))return;
  // The request events are sent only while activity propagation is on.
  AppContext.SetSwitch("System.Net.Http.EnableActivityPropagation",true);
  var listeners=Type.GetType("System.Diagnostics.DiagnosticListener, System.Diagnostics.DiagnosticSource",true);
  var all=listeners.GetProperty("AllListeners",BindingFlags.Public|BindingFlags.Static).GetValue(null);
  // IObserver is contravariant, so an observer of objects receives the listeners.
  typeof(IObservable<>).MakeGenericType(listeners).GetMethod("Subscribe").Invoke(all,new object[]{new ListenerObserver()});
 }

 // The host stays: tokens and answers name the address that the client uses.
 static Uri At(Uri uri,int port) {
  return new UriBuilder(uri){Scheme="http",Port=port}.Uri;
 }

 static void Send(HttpRequestMessage request) {
  var uri=request.RequestUri;
  if(uri==null||!uri.IsAbsoluteUri)return;
  int port;
  if(uri.IsLoopback) {
   if(uri.Scheme=="https"&&Authorities.TryGetValue(uri.Port,out port))request.RequestUri=At(uri,port);
   else if(uri.IsDefaultPort&&IsOrganization(uri.AbsolutePath))request.RequestUri=At(uri,api.Port);
  } else if(uri.Host=="login.microsoftonline.com"&&uri.AbsolutePath=="/common/discovery/instance") {
   var asked=AskedAuthority(uri.Query);
   if(asked!=null&&asked.IsLoopback&&Authorities.TryGetValue(asked.Port,out port))
    request.RequestUri=new Uri(At(asked,port),uri.PathAndQuery);
  }
 }

 static bool IsOrganization(string path) {
  return path.StartsWith("/api/data/",StringComparison.OrdinalIgnoreCase)||path.StartsWith("/XRMServices/",StringComparison.OrdinalIgnoreCase);
 }

 static Uri AskedAuthority(string query) {
  const string Name="authorization_endpoint=";
  var value=query.TrimStart('?').Split('&').FirstOrDefault(part=>part.StartsWith(Name,StringComparison.Ordinal));
  return value!=null&&Uri.TryCreate(Uri.UnescapeDataString(value.Substring(Name.Length)),UriKind.Absolute,out var uri)?uri:null;
 }

 static void Receive(HttpResponseMessage response) {
  var uri=response?.RequestMessage?.RequestUri;
  if(uri==null||response.StatusCode!=HttpStatusCode.Unauthorized||!uri.IsLoopback||uri.Port!=api.Port)return;
  if(!response.Headers.TryGetValues(Challenge,out var values))return;
  var named=values.Select(value=>Authority.Replace(value,match=>Encrypted(match.Value))).ToArray();
  response.Headers.Remove(Challenge);
  response.Headers.TryAddWithoutValidation(Challenge,named);
 }

 static string Encrypted(string address) {
  if(!Uri.TryCreate(address,UriKind.Absolute,out var authority)||!authority.IsLoopback)return address;
  var encrypted=new Uri("https"+address.Substring("http".Length));
  Authorities[encrypted.Port]=authority.Port;
  return encrypted.AbsoluteUri;
 }

 static T Member<T>(object item,string name) {
  return (T)item.GetType().GetProperty(name).GetValue(item);
 }

 sealed class ListenerObserver:IObserver<object> {
  public void OnNext(object listener) {
   if(Member<string>(listener,"Name")!="HttpHandlerDiagnosticListener")return;
   ((IObservable<KeyValuePair<string,object>>)listener).Subscribe(new RequestObserver());
  }
  public void OnCompleted(){}
  public void OnError(Exception error){}
 }

 // SocketsHttpHandler reports a request before it resolves a name or connects, and the answer before the caller gets it.
 sealed class RequestObserver:IObserver<KeyValuePair<string,object>> {
  public void OnNext(KeyValuePair<string,object> entry) {
   if(entry.Key=="System.Net.Http.HttpRequestOut.Start")Send(Member<HttpRequestMessage>(entry.Value,"Request"));
   else if(entry.Key=="System.Net.Http.HttpRequestOut.Stop")Receive(Member<HttpResponseMessage>(entry.Value,"Response"));
  }
  public void OnCompleted(){}
  public void OnError(Exception error){}
 }
}
