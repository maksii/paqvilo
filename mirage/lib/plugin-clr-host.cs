// Original Paqvilo host. Project-supplied Microsoft SDK references; no third-party emulator.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.ServiceModel;
using System.Diagnostics;
using System.Threading;
#if PAQVILO_CORECLR
using System.Text.Json;
#else
using System.Web.Script.Serialization;
#endif
using Microsoft.Xrm.Sdk;
using Microsoft.Xrm.Sdk.Query;
#if PAQVILO_WORKFLOW
using Microsoft.Xrm.Sdk.Workflow;
#endif

#if !PAQVILO_CORECLR
// The sandbox worker targets .NET Framework 4.7 or later: ServicePointManager.SecurityProtocol is SystemDefault there
// (recorded by a sandbox probe). An executable without this attribute runs in the .NET Framework's legacy mode, where it
// is Ssl3 | Tls and HTTPS calls to current services fail.
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]
#endif
public static class PaqviloPluginHost {
 // One serializer per thread: plug-in threads, the protocol reader and each Execute thread encode concurrently.
 [ThreadStatic] static JavaScriptSerializer json;
 static JavaScriptSerializer Json{get{return json??(json=new JavaScriptSerializer {MaxJsonLength=Int32.MaxValue,RecursionLimit=64});}}
 static TextWriter Output;
 // The protocol is UTF-8 JSON lines in both directions (the console code page would corrupt non-ASCII text).
 static TextReader Input;
 static readonly ConditionalWeakTable<Exception,object> AdapterUnsupported=new ConditionalWeakTable<Exception,object>();
 static readonly object AdapterMarker=new object();
 static NotSupportedException Unsupported(string message){var error=new NotSupportedException(message);AdapterUnsupported.Add(error,AdapterMarker);return error;}
 static bool IsAdapterUnsupported(Exception error){object marker;return AdapterUnsupported.TryGetValue(error,out marker);}

 // Callbacks are accepted from any thread the plug-in starts (native sandbox pq.p.5 Thread.Join and pq.p.6 Task.Run complete
 // nested SDK calls); a handle used after its invocation returned has expired.
 sealed class InvocationLease {public Assembly Plugin;public readonly Dictionary<string,object> Context;public readonly string Id;readonly Dictionary<Exception,int> CallbackErrors=new Dictionary<Exception,int>();volatile bool Closed;public InvocationLease(Dictionary<string,object> context,string id){Context=context;Id=id;}public void Check(){if(Closed)throw Unsupported("The CLR invocation has completed; its retained service or context handle has expired.");}public bool IsClosed{get{return Closed;}}public void NoteError(Exception error,int code){lock(CallbackErrors)CallbackErrors[error]=code;}public bool TryError(Exception error,out int code){lock(CallbackErrors)return CallbackErrors.TryGetValue(error,out code);}public void Close(){Closed=true;ReleaseCalls(this);}}
 // An SDK callback waits for the answer the protocol reader routes to it by call number, so concurrent callers queue.
 sealed class PendingCall {public readonly InvocationLease Lease;public readonly ManualResetEventSlim Done=new ManualResetEventSlim(false);public Dictionary<string,object> Answer;public PendingCall(InvocationLease lease){Lease=lease;}}
 static readonly Dictionary<long,PendingCall> Calls=new Dictionary<long,PendingCall>();static long NextCall;
 static long Register(InvocationLease lease,PendingCall call){lock(Calls){if(lease.IsClosed)return 0;Calls[++NextCall]=call;return NextCall;}}
 static void Answer(Dictionary<string,object> answer){PendingCall call;var id=Convert.ToInt64(Get(answer,"call",0),CultureInfo.InvariantCulture);lock(Calls){if(!Calls.TryGetValue(id,out call))return;Calls.Remove(id);}call.Answer=answer;call.Done.Set();}
 static void ReleaseCalls(InvocationLease lease){List<PendingCall> open;lock(Calls){var ids=Calls.Where(p=>p.Value.Lease==lease).Select(p=>p.Key).ToList();open=ids.Select(id=>Calls[id]).ToList();foreach(var id in ids)Calls.Remove(id);}foreach(var call in open)call.Done.Set();}
 static Dictionary<string,object> Map(object value){return value as Dictionary<string,object> ?? new Dictionary<string,object>();}
 static object Get(Dictionary<string,object> map,string key,object fallback=null){object value;return map.TryGetValue(key,out value)?value:fallback;}
 static string Str(Dictionary<string,object> map,string key,string fallback=""){return Convert.ToString(Get(map,key,fallback),CultureInfo.InvariantCulture);}
 static IEnumerable<object> Array(object value){return value as object[] ?? (value is ArrayList?((ArrayList)value).Cast<object>():new object[0]);}
 static readonly object OutputLock=new object();
 static void Send(object value){var line=Json.Serialize(value);lock(OutputLock){Output.WriteLine(line);Output.Flush();}}
 // The platform's ChangedEntityTypes shared variable is a Dictionary<String,String> (native recorder corpus: crud, depth).
 static object Platform(string key,object value){var map=value as Dictionary<string,object>;return key=="ChangedEntityTypes"&&map!=null&&map.Values.All(v=>v is string)?map.ToDictionary(p=>p.Key,p=>(string)p.Value):value;}
 static object Decode(object value){
  var m=value as Dictionary<string,object>;if(m==null)return value is object[]?((object[])value).Select(Decode).ToArray():value;
  string kind=Str(m,"$type");switch(kind){
   case "Guid":return Guid.Parse(Str(m,"value"));
   case "DateTime":return DateTime.Parse(Str(m,"value"),CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind);
   case "Decimal":return Decimal.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "Int64":return Int64.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "Bytes":return Convert.FromBase64String(Str(m,"value"));
   case "SdkArray":{var values=Array(Get(m,"values")).Select(Decode);switch(Str(m,"elementType")){case "Entity":return values.Select(v=>(Entity)v).ToArray();case "EntityReference":return values.Select(v=>(EntityReference)v).ToArray();case "OptionSetValue":return values.Select(v=>(OptionSetValue)v).ToArray();case "Money":return values.Select(v=>(Money)v).ToArray();case "EntityCollection":return values.Select(v=>(EntityCollection)v).ToArray();case "QueryExpression":return values.Select(v=>(QueryExpression)v).ToArray();case "String[]":return values.Select(v=>(string[])v).ToArray();case "PrincipalAccess":{var items=values.ToArray();var array=System.Array.CreateInstance(CrmMessageType("PrincipalAccess"),items.Length);for(var i=0;i<items.Length;i++)array.SetValue(items[i],i);return array;}case "UpsertResponse":{var items=values.ToArray();var array=System.Array.CreateInstance(ResponseType("Upsert"),items.Length);for(var i=0;i<items.Length;i++)array.SetValue(items[i],i);return array;}default:throw Unsupported("Unsupported SDK array element type: "+Str(m,"elementType"));}}
   case "PrimitiveArray":{var values=Array(Get(m,"values")).Select(Decode);switch(Str(m,"elementType")){case "String":return values.Select(v=>(string)v).ToArray();case "Int32":return values.Select(v=>(int)v).ToArray();case "Boolean":return values.Select(v=>(bool)v).ToArray();case "Int64":return values.Select(v=>(long)v).ToArray();case "Decimal":return values.Select(v=>(decimal)v).ToArray();case "Double":return values.Select(v=>(double)v).ToArray();case "DateTime":return values.Select(v=>(DateTime)v).ToArray();default:throw Unsupported("Unsupported SDK primitive array element type: "+Str(m,"elementType"));}}
   case "Double":{var number=Double.Parse(Str(m,"value"),NumberStyles.Float,CultureInfo.InvariantCulture);if(Double.IsNaN(number)||Double.IsInfinity(number))throw Unsupported("SDK Double requires a finite numeric value.");return number;}
   case "Money":return new Money(Convert.ToDecimal(Get(m,"value"),CultureInfo.InvariantCulture));
   case "OptionSetValue":return new OptionSetValue(Convert.ToInt32(Get(m,"value")));
   case "OptionSetValueCollection":return new OptionSetValueCollection(Array(Get(m,"values")).Select(v=>(OptionSetValue)Decode(v)).ToList());
   case "EntityReference":{var r=new EntityReference(Str(m,"logicalName"),Guid.Parse(Str(m,"id"))) {Name=Get(m,"name") as string,RowVersion=Get(m,"rowVersion") as string};foreach(var p in Map(Get(m,"keyAttributes")))r.KeyAttributes[p.Key]=Decode(p.Value);return r;}
   case "EntityReferenceCollection":return new EntityReferenceCollection(Array(Get(m,"values")).Select(v=>(EntityReference)Decode(v)).ToList());
   case "Relationship":{var relationship=new Relationship(Str(m,"schemaName"));if(Get(m,"primaryEntityRole")!=null)relationship.PrimaryEntityRole=(EntityRole)Enum.Parse(typeof(EntityRole),Str(m,"primaryEntityRole"));return relationship;}
   case "AliasedValue":return new AliasedValue(Str(m,"entityLogicalName"),Str(m,"attributeLogicalName"),Decode(Get(m,"value")));
   case "Entity":{var e=new Entity(Str(m,"logicalName"),Guid.Parse(Str(m,"id",Guid.Empty.ToString()))){RowVersion=Get(m,"rowVersion") as string};foreach(var p in Map(Get(m,"attributes")))e[p.Key]=Decode(p.Value);foreach(var p in Map(Get(m,"keyAttributes")))e.KeyAttributes[p.Key]=Decode(p.Value);foreach(var p in Map(Get(m,"formattedValues")))e.FormattedValues[p.Key]=p.Value==null?null:Convert.ToString(p.Value);foreach(var item in Array(Get(m,"relatedEntities"))){var related=Map(item);e.RelatedEntities[(Relationship)Decode(Get(related,"relationship"))]=(EntityCollection)Decode(Get(related,"entities"));}return e;}
   case "EntityCollection":{var entities=Array(Get(m,"entities")).Select(v=>(Entity)Decode(v)).ToList();return new EntityCollection(entities) {MoreRecords=Convert.ToBoolean(Get(m,"moreRecords",false)),PagingCookie=Get(m,"pagingCookie") as string,TotalRecordCount=Convert.ToInt32(Get(m,"totalRecordCount",-1)),EntityName=Get(m,"entityName") as string,MinActiveRowVersion=Get(m,"minActiveRowVersion") as string,TotalRecordCountLimitExceeded=Convert.ToBoolean(Get(m,"totalRecordCountLimitExceeded",false))};}
   case "ParameterCollection":{var p=new ParameterCollection();foreach(var entry in Map(Get(m,"values")))p[entry.Key]=Platform(entry.Key,Decode(entry.Value));return p;}
   case "AccessRights":return Enum.ToObject(CrmMessageType("AccessRights"),Convert.ToInt32(Get(m,"value")));
   case "PrincipalAccess":{var type=CrmMessageType("PrincipalAccess");var access=Activator.CreateInstance(type);type.GetProperty("Principal").SetValue(access,Decode(Get(m,"principal")),null);type.GetProperty("AccessMask").SetValue(access,Enum.ToObject(CrmMessageType("AccessRights"),Convert.ToInt32(Get(m,"accessMask"))),null);return access;}
   case "ConcurrencyBehavior":{var raw=Get(m,"value");if(!(raw is int)||!Enum.IsDefined(typeof(ConcurrencyBehavior),raw))throw Unsupported("Unsupported SDK ConcurrencyBehavior value.");return (ConcurrencyBehavior)(int)raw;}
   case "Dictionary":return Map(Get(m,"values")).ToDictionary(p=>p.Key,p=>Decode(p.Value));
   case "BooleanManagedProperty":{var json=Json.Serialize(new {Value=Convert.ToBoolean(Get(m,"value",false)),CanBeChanged=Convert.ToBoolean(Get(m,"canBeChanged",true)),ManagedPropertyLogicalName=Get(m,"managedPropertyLogicalName") as string});using(var stream=new MemoryStream(System.Text.Encoding.UTF8.GetBytes(json)))return (BooleanManagedProperty)new System.Runtime.Serialization.Json.DataContractJsonSerializer(typeof(BooleanManagedProperty)).ReadObject(stream);}
   case "OrganizationRequest":{var requestType=Convert.ToBoolean(Get(m,"typed",false))?RequestType(Str(m,"requestName")):null;var request=requestType!=null?(OrganizationRequest)Activator.CreateInstance(requestType):new OrganizationRequest(Str(m,"requestName"));var parameters=Decode(Get(m,"parameters")) as ParameterCollection;if(parameters==null)throw Unsupported("OrganizationRequest requires a ParameterCollection.");request.Parameters=parameters;if(Get(m,"requestId")!=null)request.RequestId=Guid.Parse(Str(m,"requestId"));return request;}
   case "OrganizationResponse":{var name=Str(m,"responseName");var type=ResponseType(Str(m,"contract",name));var response=type==null?new OrganizationResponse():(OrganizationResponse)Activator.CreateInstance(type);response.ResponseName=Get(m,"responseName") as string;foreach(var entry in Map(Get(m,"results")))response.Results[entry.Key]=Decode(entry.Value);return response;}
   case "OrganizationResponseXml":return ResponseFromXml(Str(m,"xml"));
   case "OrganizationServiceFault":return Fault(m);
   case "RelationshipQueryCollection":{var queries=new RelationshipQueryCollection();foreach(var item in Array(Get(m,"values"))){var entry=Map(item);queries[(Relationship)Decode(Get(entry,"relationship"))]=(QueryBase)Decode(Get(entry,"query"));}return queries;}
   case "Single":return Single.Parse(Str(m,"value"),NumberStyles.Float,CultureInfo.InvariantCulture);
   case "Int16":return Int16.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "UInt16":return UInt16.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "UInt32":return UInt32.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "UInt64":return UInt64.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "Byte":return Byte.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "SByte":return SByte.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "Char":return Str(m,"value")[0];
   case "TimeSpan":return TimeSpan.Parse(Str(m,"value"),CultureInfo.InvariantCulture);
   case "DateTimeOffset":return DateTimeOffset.Parse(Str(m,"value"),CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind);
   case "Enum":return Enum.ToObject(WireType(Str(m,"type")),Convert.ToInt64(Get(m,"value"),CultureInfo.InvariantCulture));
   case "List":{var list=(IList)Activator.CreateInstance(typeof(List<>).MakeGenericType(WireType(Str(m,"elementType"))));foreach(var item in Array(Get(m,"values")))list.Add(Decode(item));return list;}
   case "Array":{var items=Array(Get(m,"values")).Select(Decode).ToArray();var array=System.Array.CreateInstance(WireType(Str(m,"elementType")),items.Length);for(var i=0;i<items.Length;i++)array.SetValue(items[i],i);return array;}
   case "Collection":{var collection=(IList)Activator.CreateInstance(SdkType(Str(m,"type")),true);foreach(var item in Array(Get(m,"values")))collection.Add(Decode(item));return collection;}
   case "Object":{var objectType=SdkType(Str(m,"type"));var instance=Activator.CreateInstance(objectType,true);foreach(var member in Map(Get(m,"members"))){var property=objectType.GetProperty(member.Key,BindingFlags.Instance|BindingFlags.Public|BindingFlags.NonPublic);if(property==null||property.GetSetMethod(true)==null)throw Unsupported("Unsupported SDK member: "+objectType.Name+"."+member.Key);property.SetValue(instance,Decode(member.Value),null);}return instance;}
   case "FetchExpression":return new FetchExpression(Str(m,"query"));
   case "ColumnSet":return Columns(m);
   case "ExecutionContext":return ContextProxy(Map(Get(m,"values")).ToDictionary(p=>p.Key,p=>Decode(p.Value)));
   case "EntityImageCollection":return Images(Get(m,"values"));
   case "EntityImageCollectionArray":return Array(Get(m,"values")).Select(v=>(EntityImageCollection)Decode(v)).ToArray();
   case "GuidArray":return Array(Get(m,"values")).Select(v=>v is string?Guid.Parse((string)v):(Guid)Decode(v)).ToArray();
   case "QueryExpression":{var q=new QueryExpression(Str(m,"entityName")){ColumnSet=m.ContainsKey("columnSet")?Columns(Get(m,"columnSet")):new ColumnSet(false),Criteria=DecodeFilter(Get(m,"criteria")),Distinct=Convert.ToBoolean(Get(m,"distinct",false)),NoLock=Convert.ToBoolean(Get(m,"noLock",false))};SetOptional(q,"QueryHints",Get(m,"queryHints"));SetOptional(q,"DataSource",Get(m,"dataSource"));SetOptional(q,"ForceSeek",Get(m,"forceSeek"));if(Get(m,"topCount")!=null)q.TopCount=Convert.ToInt32(Get(m,"topCount"));if(m.ContainsKey("pageInfo"))q.PageInfo=DecodePaging(q.PageInfo,Get(m,"pageInfo"));foreach(var link in Array(Get(m,"linkEntities")))q.LinkEntities.Add((LinkEntity)Decode(link));foreach(var item in Array(Get(m,"orders"))){var o=Map(item);q.Orders.Add(DecodeOrder(o));}return q;}
   case "LinkEntity":{var link=new LinkEntity(Str(m,"linkFromEntityName"),Str(m,"linkToEntityName"),Str(m,"linkFromAttributeName"),Str(m,"linkToAttributeName"),(JoinOperator)Enum.Parse(typeof(JoinOperator),Str(m,"joinOperator","Inner"))){Columns=m.ContainsKey("columns")?Columns(Get(m,"columns")):new ColumnSet(false),LinkCriteria=DecodeFilter(Get(m,"linkCriteria")),EntityAlias=Get(m,"entityAlias") as string};SetOptional(link,"ForceSeek",Get(m,"forceSeek"));foreach(var child in Array(Get(m,"linkEntities")))link.LinkEntities.Add((LinkEntity)Decode(child));foreach(var item in Array(Get(m,"orders"))){var o=Map(item);link.Orders.Add(DecodeOrder(o));}return link;}
   case "QueryByAttribute":{var q=new QueryByAttribute(Str(m,"entityName")){ColumnSet=m.ContainsKey("columnSet")?Columns(Get(m,"columnSet")):new ColumnSet(false)};q.Attributes.AddRange(Array(Get(m,"attributes")).Select(v=>Convert.ToString(v)));q.Values.AddRange(Array(Get(m,"values")).Select(Decode));if(Get(m,"topCount")!=null)q.TopCount=Convert.ToInt32(Get(m,"topCount"));if(m.ContainsKey("pageInfo"))q.PageInfo=DecodePaging(q.PageInfo,Get(m,"pageInfo"));foreach(var item in Array(Get(m,"orders"))){var o=Map(item);q.Orders.Add(DecodeOrder(o));}return q;}
   case "":return m.ToDictionary(p=>p.Key,p=>Decode(p.Value));
   default:throw Unsupported("Unsupported SDK wire type: "+kind);
  }
 }
 // Microsoft.Crm.Sdk.Messages value types (the plug-in's Microsoft.Crm.Sdk.Proxy), resolved by name.
 static Type CrmMessageType(string name){return Type.GetType("Microsoft.Crm.Sdk.Messages."+name+", Microsoft.Crm.Sdk.Proxy",true);}
 // The message classes of a request name: Microsoft.Xrm.Sdk.Messages, then Microsoft.Crm.Sdk.Messages of the Proxy the
 // runtime supplies; null for a message without a class (a custom API, which keeps the base OrganizationRequest/Response).
 static Type ProxyType(string fullName){try{return Type.GetType(fullName+", Microsoft.Crm.Sdk.Proxy",false);}catch(FileLoadException){return null;}catch(BadImageFormatException){return null;}}
 static Type MessageType(string name,Type root){var type=typeof(OrganizationResponse).Assembly.GetType("Microsoft.Xrm.Sdk.Messages."+name,false)??ProxyType("Microsoft.Crm.Sdk.Messages."+name);return type!=null&&root.IsAssignableFrom(type)?type:null;}
 static Type RequestType(string name){return MessageType(name+"Request",typeof(OrganizationRequest));}
 static Type ResponseType(string name){return MessageType(name+"Response",typeof(OrganizationResponse));}
 static bool IsSdkAssembly(Assembly assembly){return assembly==typeof(Entity).Assembly||assembly.GetName().Name=="Microsoft.Crm.Sdk.Proxy";}
 static Type SdkType(string fullName){var type=typeof(Entity).Assembly.GetType(fullName,false)??ProxyType(fullName);if(type==null)throw Unsupported("Unknown SDK type: "+fullName);return type;}
 // Element and enum types on the wire: System types by full name, else SDK types.
 static Type WireType(string fullName){return fullName.StartsWith("System.",StringComparison.Ordinal)&&!fullName.Contains(",")?Type.GetType(fullName,true):SdkType(fullName);}
 static bool WireTypeName(Type type){return type.Assembly==typeof(object).Assembly&&type.Namespace=="System"||IsSdkAssembly(type.Assembly);}
 static OrganizationServiceFault Fault(Dictionary<string,object> fault){var transaction=Get(fault,"faultedRequestIndex")==null?null:typeof(OrganizationServiceFault).Assembly.GetType("Microsoft.Xrm.Sdk.ExecuteTransactionFault",false);var detail=transaction==null?new OrganizationServiceFault():(OrganizationServiceFault)Activator.CreateInstance(transaction);if(transaction!=null)transaction.GetProperty("FaultedRequestIndex").SetValue(detail,Convert.ToInt32(Get(fault,"faultedRequestIndex")),null);detail.ErrorCode=Convert.ToInt32(Get(fault,"errorCode"));detail.Message=Str(fault,"message");detail.Timestamp=DateTime.Parse(Str(fault,"timestamp"),CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind);foreach(var entry in Map(Get(fault,"errorDetails")))detail.ErrorDetails[entry.Key]=Decode(entry.Value);return detail;}
 // A response the organization answers as SOAP Execute XML (metadata messages): the official DataContractSerializer reads
 // its ExecuteResult, resolving xsi:type names against the SDK and Proxy contracts as an SDK client does.
 static OrganizationResponse ResponseFromXml(string xml){using(var reader=System.Xml.XmlReader.Create(new StringReader(xml))){while(reader.Read())if(reader.NodeType==System.Xml.XmlNodeType.Element&&reader.LocalName=="ExecuteResult")return (OrganizationResponse)new System.Runtime.Serialization.DataContractSerializer(typeof(OrganizationResponse),new System.Runtime.Serialization.DataContractSerializerSettings{DataContractResolver=new SdkContractResolver()}).ReadObject(reader,false);}throw Unsupported("The organization's SOAP answer has no ExecuteResult.");}
 sealed class SdkContractResolver:System.Runtime.Serialization.DataContractResolver {
  static Dictionary<string,Type> Contracts;
  static Dictionary<string,Type> Build(){var result=new Dictionary<string,Type>();foreach(var assembly in new[]{typeof(Entity).Assembly,ProxyType("Microsoft.Crm.Sdk.Messages.WhoAmIRequest")==null?null:ProxyType("Microsoft.Crm.Sdk.Messages.WhoAmIRequest").Assembly}){if(assembly==null)continue;var defaults=assembly.GetCustomAttributes(typeof(System.Runtime.Serialization.ContractNamespaceAttribute),false).Cast<System.Runtime.Serialization.ContractNamespaceAttribute>().ToDictionary(a=>a.ClrNamespace??"",a=>a.ContractNamespace);Type[] types;try{types=assembly.GetTypes();}catch(ReflectionTypeLoadException error){types=error.Types.Where(t=>t!=null).ToArray();}foreach(var type in types){if(type.IsGenericTypeDefinition)continue;var contract=type.GetCustomAttributes(typeof(System.Runtime.Serialization.DataContractAttribute),false).Cast<System.Runtime.Serialization.DataContractAttribute>().FirstOrDefault();var collection=type.GetCustomAttributes(typeof(System.Runtime.Serialization.CollectionDataContractAttribute),false).Cast<System.Runtime.Serialization.CollectionDataContractAttribute>().FirstOrDefault();if(contract==null&&collection==null)continue;string fallback;var ns=contract!=null&&contract.IsNamespaceSetExplicitly?contract.Namespace:collection!=null&&collection.IsNamespaceSetExplicitly?collection.Namespace:defaults.TryGetValue(type.Namespace??"",out fallback)?fallback:"http://schemas.datacontract.org/2004/07/"+type.Namespace;var name=contract!=null&&contract.IsNameSetExplicitly?contract.Name:collection!=null&&collection.IsNameSetExplicitly?collection.Name:type.Name;result[ns+"|"+name]=type;}}return result;}
  public override Type ResolveName(string typeName,string typeNamespace,Type declaredType,System.Runtime.Serialization.DataContractResolver knownTypeResolver){var known=knownTypeResolver.ResolveName(typeName,typeNamespace,declaredType,null);if(known!=null)return known;var contracts=Contracts??(Contracts=Build());Type type;if(contracts.TryGetValue(typeNamespace+"|"+typeName,out type))return type;if(typeName.StartsWith("ArrayOf",StringComparison.Ordinal)){if(typeNamespace=="http://schemas.microsoft.com/2003/10/Serialization/Arrays"){switch(typeName){case "ArrayOfstring":return typeof(string[]);case "ArrayOfint":return typeof(int[]);case "ArrayOfguid":return typeof(Guid[]);case "ArrayOflong":return typeof(long[]);case "ArrayOfboolean":return typeof(bool[]);}}var element=ResolveName(typeName.Substring(7),typeNamespace,null,knownTypeResolver);if(element!=null)return element.MakeArrayType();}return null;}
  public override bool TryResolveType(Type type,Type declaredType,System.Runtime.Serialization.DataContractResolver knownTypeResolver,out System.Xml.XmlDictionaryString typeName,out System.Xml.XmlDictionaryString typeNamespace){return knownTypeResolver.TryResolveType(type,declaredType,null,out typeName,out typeNamespace);}
 }
 // The PluginHttpStatusCode a plug-in gives its exception; an older SDK has none.
 static object HttpStatus(InvalidPluginExecutionException cause){var status=Optional(cause,"HttpStatus");return status==null?null:(object)Convert.ToInt32(status);}
 static object Optional(object value,string property){var p=value.GetType().GetProperty(property);return p==null?null:p.GetValue(value,null);}
 static void SetOptional(object value,string property,object setting){if(setting==null)return;var p=value.GetType().GetProperty(property);if(p==null)throw Unsupported("Installed SDK lacks "+property+".");p.SetValue(value,setting,null);}
 static ColumnSet Columns(object value){if(value==null)return null;var m=Map(value);var columns=Convert.ToBoolean(Get(m,"allColumns",false))?new ColumnSet(true):new ColumnSet(Array(Get(m,"columns")).Select(v=>Convert.ToString(v)).ToArray());var expressions=Array(Get(m,"attributeExpressions")).ToArray();if(expressions.Length>0){var list=Optional(columns,"AttributeExpressions") as IList;if(list==null)throw Unsupported("Installed SDK lacks ColumnSet.AttributeExpressions.");foreach(var item in expressions)list.Add(Decode(item));}return columns;}
 static PagingInfo DecodePaging(PagingInfo page,object value){if(value==null)return null;page=page??new PagingInfo();var m=Map(value);page.Count=Convert.ToInt32(Get(m,"count",0));page.PageNumber=Convert.ToInt32(Get(m,"pageNumber",0));page.PagingCookie=Get(m,"pagingCookie") as string;page.ReturnTotalRecordCount=Convert.ToBoolean(Get(m,"returnTotalRecordCount",false));return page;}
 static FilterExpression DecodeFilter(object value){var m=Map(value);var f=new FilterExpression(Str(m,"operatorName","And")=="Or"?LogicalOperator.Or:LogicalOperator.And);foreach(var item in Array(Get(m,"conditions"))){var c=Map(item);var condition=new ConditionExpression(Str(c,"attributeName"),(ConditionOperator)Enum.Parse(typeof(ConditionOperator),Str(c,"operatorName")),Array(Get(c,"values")).Select(Decode).ToArray());condition.EntityName=Get(c,"entityName") as string;if(Convert.ToBoolean(Get(c,"compareColumns",false))){var compare=typeof(ConditionExpression).GetProperty("CompareColumns");if(compare==null)throw Unsupported("Installed SDK lacks CompareColumns.");compare.SetValue(condition,true,null);}f.Conditions.Add(condition);}foreach(var child in Array(Get(m,"filters")))f.Filters.Add(DecodeFilter(child));if(Get(m,"filterHint")!=null){var hint=typeof(FilterExpression).GetProperty("FilterHint");if(hint==null)throw Unsupported("Installed SDK lacks FilterHint.");hint.SetValue(f,Str(m,"filterHint"),null);}if(Convert.ToBoolean(Get(m,"isQuickFindFilter",false)))f.IsQuickFindFilter=true;if(Get(m,"anyAllFilterLinkEntity")!=null){var property=typeof(FilterExpression).GetProperty("AnyAllFilterLinkEntity");if(property==null)throw Unsupported("Installed SDK lacks AnyAllFilterLinkEntity.");property.SetValue(f,(LinkEntity)Decode(Get(m,"anyAllFilterLinkEntity")),null);}return f;}
 static object Encode(object value,int depth=0){
  if(depth>64)throw Unsupported("SDK value nesting exceeds 64.");if(value is long)return new Dictionary<string,object>{{"$type","Int64"},{"value",((long)value).ToString(CultureInfo.InvariantCulture)}};if(value is decimal)return new Dictionary<string,object>{{"$type","Decimal"},{"value",((decimal)value).ToString(CultureInfo.InvariantCulture)}};if(value is double){var number=(double)value;if(Double.IsNaN(number)||Double.IsInfinity(number))throw Unsupported("SDK Double requires a finite numeric value.");return new Dictionary<string,object>{{"$type","Double"},{"value",number.ToString("R",CultureInfo.InvariantCulture)}};}if(value==null||value is string||value is bool||value is int)return value;
  if(value is ConcurrencyBehavior){if(!Enum.IsDefined(typeof(ConcurrencyBehavior),value))throw Unsupported("Unsupported SDK ConcurrencyBehavior value.");return new Dictionary<string,object>{{"$type","ConcurrencyBehavior"},{"value",(int)(ConcurrencyBehavior)value}};}
  if(value is Guid)return new Dictionary<string,object>{{"$type","Guid"},{"value",value.ToString()}};
  if(value is float)return Scalar("Single",((float)value).ToString("R",CultureInfo.InvariantCulture));if(value is short)return Scalar("Int16",((short)value).ToString(CultureInfo.InvariantCulture));if(value is ushort)return Scalar("UInt16",((ushort)value).ToString(CultureInfo.InvariantCulture));if(value is uint)return Scalar("UInt32",((uint)value).ToString(CultureInfo.InvariantCulture));if(value is ulong)return Scalar("UInt64",((ulong)value).ToString(CultureInfo.InvariantCulture));if(value is byte)return Scalar("Byte",((byte)value).ToString(CultureInfo.InvariantCulture));if(value is sbyte)return Scalar("SByte",((sbyte)value).ToString(CultureInfo.InvariantCulture));if(value is char)return Scalar("Char",value.ToString());if(value is TimeSpan)return Scalar("TimeSpan",((TimeSpan)value).ToString("c",CultureInfo.InvariantCulture));if(value is DateTimeOffset)return Scalar("DateTimeOffset",((DateTimeOffset)value).ToString("o",CultureInfo.InvariantCulture));
  if(value is RelationshipQueryCollection)return new Dictionary<string,object>{{"$type","RelationshipQueryCollection"},{"values",((RelationshipQueryCollection)value).Select(p=>(object)new Dictionary<string,object>{{"relationship",Encode(p.Key,depth+1)},{"query",Encode(p.Value,depth+1)}}).ToArray()}};
  if(value is OrganizationServiceFault){var fault=(OrganizationServiceFault)value;var wire=new Dictionary<string,object>{{"$type","OrganizationServiceFault"},{"errorCode",fault.ErrorCode},{"message",fault.Message},{"timestamp",fault.Timestamp.ToString("o",CultureInfo.InvariantCulture)},{"errorDetails",fault.ErrorDetails.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1))}};var index=fault.GetType().GetProperty("FaultedRequestIndex");if(index!=null)wire["faultedRequestIndex"]=index.GetValue(fault,null);return wire;}
  if(value.GetType().FullName=="Microsoft.Crm.Sdk.Messages.AccessRights")return new Dictionary<string,object>{{"$type","AccessRights"},{"value",Convert.ToInt32(value)}};
  if(value.GetType().FullName=="Microsoft.Crm.Sdk.Messages.PrincipalAccess"){var type=value.GetType();return new Dictionary<string,object>{{"$type","PrincipalAccess"},{"principal",Encode(type.GetProperty("Principal").GetValue(value,null),depth+1)},{"accessMask",Convert.ToInt32(type.GetProperty("AccessMask").GetValue(value,null))}};}
  if(value is System.Array&&value.GetType().GetElementType().FullName=="Microsoft.Crm.Sdk.Messages.PrincipalAccess")return new Dictionary<string,object>{{"$type","SdkArray"},{"elementType","PrincipalAccess"},{"values",((System.Array)value).Cast<object>().Select(v=>Encode(v,depth+1)).ToArray()}};
  if(value is DateTime)return new Dictionary<string,object>{{"$type","DateTime"},{"value",((DateTime)value).ToString("o",CultureInfo.InvariantCulture)}};
  if(value is Money)return new Dictionary<string,object>{{"$type","Money"},{"value",((Money)value).Value.ToString(CultureInfo.InvariantCulture)}};
  if(value is OptionSetValue)return new Dictionary<string,object>{{"$type","OptionSetValue"},{"value",((OptionSetValue)value).Value}};
  if(value is OptionSetValueCollection)return new Dictionary<string,object>{{"$type","OptionSetValueCollection"},{"values",((OptionSetValueCollection)value).Select(v=>Wire(v,depth+1)).ToArray()}};
  if(value is EntityReference){var r=(EntityReference)value;var wire=new Dictionary<string,object>{{"$type","EntityReference"},{"logicalName",r.LogicalName},{"id",r.Id.ToString()},{"name",r.Name}};if(r.KeyAttributes.Count>0)wire["keyAttributes"]=r.KeyAttributes.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1));if(r.RowVersion!=null)wire["rowVersion"]=r.RowVersion;return wire;}
  if(value is EntityReferenceCollection)return new Dictionary<string,object>{{"$type","EntityReferenceCollection"},{"values",((EntityReferenceCollection)value).Select(v=>Wire(v,depth+1)).ToArray()}};
  if(value is Relationship){var r=(Relationship)value;return new Dictionary<string,object>{{"$type","Relationship"},{"schemaName",r.SchemaName},{"primaryEntityRole",r.PrimaryEntityRole.HasValue?(object)r.PrimaryEntityRole.Value.ToString():null}};}
  if(value is AliasedValue){var a=(AliasedValue)value;return new Dictionary<string,object>{{"$type","AliasedValue"},{"entityLogicalName",a.EntityLogicalName},{"attributeLogicalName",a.AttributeLogicalName},{"value",Encode(a.Value,depth+1)}};}
  if(value is Entity){var e=(Entity)value;var wire=new Dictionary<string,object>{{"$type","Entity"},{"logicalName",e.LogicalName},{"id",e.Id.ToString()},{"attributes",e.Attributes.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1))},{"formattedValues",e.FormattedValues.ToDictionary(p=>p.Key,p=>(object)p.Value)}};if(e.KeyAttributes.Count>0)wire["keyAttributes"]=e.KeyAttributes.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1));if(e.RowVersion!=null)wire["rowVersion"]=e.RowVersion;if(e.RelatedEntities.Count>0)wire["relatedEntities"]=e.RelatedEntities.Select(p=>(object)new Dictionary<string,object>{{"relationship",Encode(p.Key,depth+1)},{"entities",Encode(p.Value,depth+1)}}).ToArray();return wire;}
  if(value is EntityCollection){var e=(EntityCollection)value;var wire=new Dictionary<string,object>{{"$type","EntityCollection"},{"entities",e.Entities.Select(v=>Encode(v,depth+1)).ToArray()},{"moreRecords",e.MoreRecords},{"pagingCookie",e.PagingCookie},{"totalRecordCount",e.TotalRecordCount}};if(e.EntityName!=null)wire["entityName"]=e.EntityName;if(e.MinActiveRowVersion!=null)wire["minActiveRowVersion"]=e.MinActiveRowVersion;if(e.TotalRecordCountLimitExceeded)wire["totalRecordCountLimitExceeded"]=true;return wire;}
  if(value is EntityImageCollection[])return new Dictionary<string,object>{{"$type","EntityImageCollectionArray"},{"values",((EntityImageCollection[])value).Select(v=>Wire(v,depth+1)).ToArray()}};
  if(value is Guid[])return new Dictionary<string,object>{{"$type","GuidArray"},{"values",((Guid[])value).Select(v=>v.ToString()).ToArray()}};
  if(value is EntityImageCollection)return new Dictionary<string,object>{{"$type","EntityImageCollection"},{"values",((EntityImageCollection)value).ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1))}};
  if(value is IPluginExecutionContext){var local=value as LocalContext;if(local==null)throw Unsupported("Unbound ParentContext implementation.");if(local.Lease!=null)local.Lease.Check();return EncodeContext(local.Data,depth+1);}
  if(value is ParameterCollection)return new Dictionary<string,object>{{"$type","ParameterCollection"},{"values",((ParameterCollection)value).ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1))}};
  if(value is ColumnSet){var c=(ColumnSet)value;var wire=new Dictionary<string,object>{{"$type","ColumnSet"},{"allColumns",c.AllColumns},{"columns",c.Columns.ToArray()}};var expressions=Optional(c,"AttributeExpressions") as IEnumerable;if(expressions!=null&&expressions.Cast<object>().Any())wire["attributeExpressions"]=expressions.Cast<object>().Select(v=>Encode(v,depth+1)).ToArray();return wire;}
  if(value is FetchExpression)return new Dictionary<string,object>{{"$type","FetchExpression"},{"query",((FetchExpression)value).Query}};
  if(value is QueryByAttribute){var q=(QueryByAttribute)value;return new Dictionary<string,object>{{"$type","QueryByAttribute"},{"entityName",q.EntityName},{"columnSet",Encode(q.ColumnSet)},{"attributes",q.Attributes.ToArray()},{"values",q.Values.Select(v=>Wire(v)).ToArray()},{"topCount",q.TopCount},{"orders",Orders(q.Orders)},{"pageInfo",Paging(q.PageInfo)}};}
  if(value is QueryExpression){var q=(QueryExpression)value;RejectConfigured(q,"SubQueryExpression");return With(new Dictionary<string,object>{{"$type","QueryExpression"},{"linkEntities",q.LinkEntities.Select(v=>Encode(v,depth+1)).ToArray()},{"entityName",q.EntityName},{"columnSet",Encode(q.ColumnSet)},{"criteria",Filter(q.Criteria)},{"orders",Orders(q.Orders)},{"topCount",q.TopCount},{"distinct",q.Distinct},{"noLock",q.NoLock},{"queryHints",Optional(q,"QueryHints")},{"dataSource",Optional(q,"DataSource")},{"pageInfo",Paging(q.PageInfo)}},"forceSeek",Optional(q,"ForceSeek"));}
  if(value is LinkEntity){var link=(LinkEntity)value;return With(new Dictionary<string,object>{{"$type","LinkEntity"},{"linkFromEntityName",link.LinkFromEntityName},{"linkToEntityName",link.LinkToEntityName},{"linkFromAttributeName",link.LinkFromAttributeName},{"linkToAttributeName",link.LinkToAttributeName},{"joinOperator",link.JoinOperator.ToString()},{"entityAlias",link.EntityAlias},{"columns",Encode(link.Columns,depth+1)},{"linkCriteria",Filter(link.LinkCriteria)},{"orders",Orders(link.Orders)},{"linkEntities",link.LinkEntities.Select(v=>Encode(v,depth+1)).ToArray()}},"forceSeek",Optional(link,"ForceSeek"));}
  if(value is OrganizationRequest){var r=(OrganizationRequest)value;var typed=value.GetType()==RequestType(r.RequestName);return new Dictionary<string,object>{{"$type","OrganizationRequest"},{"requestName",r.RequestName},{"requestId",r.RequestId.HasValue?(object)r.RequestId.Value.ToString():null},{"typed",typed},{"parameters",Encode(r.Parameters)}};}
  if(value is BooleanManagedProperty){var managed=(BooleanManagedProperty)value;return new Dictionary<string,object>{{"$type","BooleanManagedProperty"},{"value",managed.Value},{"canBeChanged",managed.CanBeChanged},{"managedPropertyLogicalName",managed.ManagedPropertyLogicalName}};}
  if(value is OrganizationResponse){var response=(OrganizationResponse)value;var contract=value.GetType().Name.EndsWith("Response",StringComparison.Ordinal)?value.GetType().Name.Substring(0,value.GetType().Name.Length-8):null;var custom=value.GetType()==typeof(OrganizationResponse)||contract==null||value.GetType()!=ResponseType(contract);if(custom)contract=null;return new Dictionary<string,object>{{"$type","OrganizationResponse"},{"responseName",response.ResponseName},{"contract",contract},{"custom",custom},{"results",response.Results.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1))}};}
  if(value is Dictionary<string,string>)return ((Dictionary<string,string>)value).ToDictionary(p=>p.Key,p=>(object)p.Value);
  if(value is IDictionary<string,object>){if(value.GetType()!=typeof(Dictionary<string,object>))throw Unsupported("Unsupported SDK dictionary implementation: "+value.GetType().FullName);var dictionary=(IDictionary<string,object>)value;var entries=dictionary.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1));return dictionary.ContainsKey("$type")?new Dictionary<string,object>{{"$type","Dictionary"},{"values",entries}}:entries;}
  if(value is byte[])return new Dictionary<string,object>{{"$type","Bytes"},{"value",Convert.ToBase64String((byte[])value)}};
  if(value is System.Array&&value.GetType()!=typeof(object[])){var array=(System.Array)value;var element=array.GetType().GetElementType();var primitive=new[]{typeof(string),typeof(int),typeof(bool),typeof(long),typeof(decimal),typeof(double),typeof(DateTime)}.Contains(element);var sdk=new[]{typeof(Entity),typeof(EntityReference),typeof(OptionSetValue),typeof(Money),typeof(EntityCollection),typeof(QueryExpression),typeof(string[])}.Contains(element);if(array.Rank!=1)throw Unsupported("Unsupported SDK array type: "+array.GetType().FullName);if(!primitive&&!sdk){if(!WireTypeName(element))throw Unsupported("Unsupported SDK array type: "+array.GetType().FullName);return new Dictionary<string,object>{{"$type","Array"},{"elementType",element.FullName},{"values",array.Cast<object>().Select(v=>Wire(v,depth+1)).ToArray()}};}return new Dictionary<string,object>{{"$type",primitive?"PrimitiveArray":"SdkArray"},{"elementType",element.Name},{"values",array.Cast<object>().Select(v=>Wire(v,depth+1)).ToArray()}};}
  if(value is object[])return ((object[])value).Select(v=>Wire(v,depth+1)).ToArray();
  var valueType=value.GetType();
  if(valueType.IsEnum&&WireTypeName(valueType))return new Dictionary<string,object>{{"$type","Enum"},{"type",valueType.FullName},{"value",Convert.ToInt64(value,CultureInfo.InvariantCulture)}};
  if(valueType.IsGenericType&&valueType.GetGenericTypeDefinition()==typeof(List<>)&&WireTypeName(valueType.GetGenericArguments()[0]))return new Dictionary<string,object>{{"$type","List"},{"elementType",valueType.GetGenericArguments()[0].FullName},{"values",((IList)value).Cast<object>().Select(v=>Wire(v,depth+1)).ToArray()}};
  if(IsSdkAssembly(valueType.Assembly)&&value is IList)return new Dictionary<string,object>{{"$type","Collection"},{"type",valueType.FullName},{"values",((IList)value).Cast<object>().Select(v=>Wire(v,depth+1)).ToArray()}};
  if(IsSdkAssembly(valueType.Assembly)&&valueType.GetCustomAttributes(typeof(System.Runtime.Serialization.DataContractAttribute),true).Any())return new Dictionary<string,object>{{"$type","Object"},{"type",valueType.FullName},{"members",valueType.GetProperties(BindingFlags.Instance|BindingFlags.Public|BindingFlags.NonPublic).Where(p=>p.GetIndexParameters().Length==0&&p.GetCustomAttributes(typeof(System.Runtime.Serialization.DataMemberAttribute),true).Any()&&p.GetGetMethod(true)!=null).ToDictionary(p=>p.Name,p=>Wire(p.GetValue(value,null),depth+1))}};
  throw Unsupported("Unsupported SDK value type: "+valueType.FullName);
 }
 // An optional member is on the wire only when it is set.
 static Dictionary<string,object> With(Dictionary<string,object> wire,string key,object value){if(value!=null)wire[key]=value;return wire;}
 static Dictionary<string,object> Scalar(string type,string text){return new Dictionary<string,object>{{"$type",type},{"value",text}};}
 static object Wire(object value,int depth=0){return value is Guid?new Dictionary<string,object>{{"$type","Guid"},{"value",value.ToString()}}:Encode(value,depth);}
 static void RejectConfigured(object value,params string[] names){foreach(var name in names){var property=value.GetType().GetProperty(name);if(property==null)continue;var item=property.GetValue(value,null);if(item==null||item is bool&&!(bool)item||item is string&&((string)item).Length==0||item is IEnumerable&&!((IEnumerable)item).Cast<object>().Any())continue;throw Unsupported("Unsupported configured SDK property: "+value.GetType().Name+"."+name);}}
 static object Paging(PagingInfo page){if(page==null)return null;return new {count=page.Count,pageNumber=page.PageNumber,pagingCookie=page.PagingCookie,returnTotalRecordCount=page.ReturnTotalRecordCount};}
 static OrderExpression DecodeOrder(Dictionary<string,object> value){var order=new OrderExpression(Str(value,"attributeName"),Convert.ToBoolean(Get(value,"descending",false))?OrderType.Descending:OrderType.Ascending);if(Get(value,"entityName")!=null){var property=typeof(OrderExpression).GetProperty("EntityName");if(property==null)throw Unsupported("Installed SDK lacks order EntityName.");property.SetValue(order,Str(value,"entityName"),null);}SetOptional(order,"Alias",Get(value,"alias"));return order;}
 static object Orders(IEnumerable<OrderExpression> orders){return orders.Select(o=>{var result=new Dictionary<string,object>{{"attributeName",o.AttributeName},{"descending",o.OrderType==OrderType.Descending}};var alias=Optional(o,"Alias");if(alias!=null)result["alias"]=alias;var property=typeof(OrderExpression).GetProperty("EntityName");var entity=property==null?null:property.GetValue(o,null);if(entity!=null)result["entityName"]=entity;return result;}).ToArray();}
 static object Filter(FilterExpression filter){var result=new Dictionary<string,object>{{"operatorName",filter.FilterOperator.ToString()},{"conditions",filter.Conditions.Select(c=>{var comparison=new Dictionary<string,object>{{"attributeName",c.AttributeName},{"entityName",c.EntityName},{"operatorName",c.Operator.ToString()},{"values",c.Values.Select(v=>Wire(v)).ToArray()}};var compare=typeof(ConditionExpression).GetProperty("CompareColumns");if(compare!=null&&Convert.ToBoolean(compare.GetValue(c,null)))comparison["compareColumns"]=true;return comparison;}).ToArray()},{"filters",filter.Filters.Select(Filter).ToArray()}};var hint=typeof(FilterExpression).GetProperty("FilterHint");var hintValue=hint==null?null:hint.GetValue(filter,null);if(hintValue!=null)result["filterHint"]=hintValue;if(filter.IsQuickFindFilter)result["isQuickFindFilter"]=true;var property=typeof(FilterExpression).GetProperty("AnyAllFilterLinkEntity");var link=property==null?null:property.GetValue(filter,null);if(link!=null)result["anyAllFilterLinkEntity"]=Encode(link);return result;}
 static object EncodeContext(Dictionary<string,object> context,int depth=0){return new Dictionary<string,object>{{"$type","ExecutionContext"},{"values",context.ToDictionary(p=>p.Key,p=>Wire(p.Value,depth+1))}};}
 static object Rpc(InvocationLease lease,string method,object[] args,Guid? user){lease.Check();var arguments=args.Select(a=>Wire(a)).ToArray();var call=new PendingCall(lease);var id=Register(lease,call);lease.Check();Send(new {kind="rpc",invocationId=lease.Id,call=id,method=method,arguments=arguments,userId=user.HasValue?(object)user.Value.ToString():null});call.Done.Wait();lease.Check();var answer=call.Answer??new Dictionary<string,object>();if(Str(answer,"kind")!="rpc-answer")throw new InvalidOperationException("Invalid SDK RPC answer.");var error=Map(Get(answer,"error"));if(error.Count>0){if(Str(error,"clrExceptionType")=="System.ArgumentException"&&Str(error,"code")=="LocalPluginTagDuplicate"){var argument=new ArgumentException(Str(error,"message"));lease.NoteError(argument,unchecked((int)0x80040224));throw argument;}var fault=Map(Get(error,"organizationServiceFault"));if(fault.Count>0){var detail=Fault(fault);throw new FaultException<OrganizationServiceFault>(detail,new FaultReason(detail.Message));}throw Unsupported("Local SDK callback cannot supply a native OrganizationServiceFault for "+Str(error,"code")+": "+Str(error,"message"));}return Decode(Get(answer,"value"));}
 // Native hands plug-ins a concrete context object implementing every context interface of the
 // installed SDK, so interface checks behave as they do online; the concrete type is local (native
 // CDSRunTime.Sandbox.Contract.GrpcSandboxPluginExecutionContext), so GetType names differ.
 static object ContextProxy(Dictionary<string,object> context,InvocationLease lease=null){return new LocalContext(context,lease);}
 class LocalContext:
#if PAQVILO_CONTEXT7
  IPluginExecutionContext7
#else
  IPluginExecutionContext4
#endif
 {
  internal readonly Dictionary<string,object> Data;internal readonly InvocationLease Lease;
  internal LocalContext(Dictionary<string,object> data,InvocationLease lease){Data=data;Lease=lease;}
  T V<T>(string name){if(Lease!=null)Lease.Check();object value;if(!Data.TryGetValue(name,out value))throw Unsupported("Unconfigured execution context property: "+name);return value==null?default(T):(T)value;}
  public int Mode{get{return V<int>("Mode");}}
  public int IsolationMode{get{return V<int>("IsolationMode");}}
  public int Depth{get{return V<int>("Depth");}}
  public string MessageName{get{return V<string>("MessageName");}}
  public string PrimaryEntityName{get{return V<string>("PrimaryEntityName");}}
  public Guid? RequestId{get{return V<Guid?>("RequestId");}}
  public string SecondaryEntityName{get{return V<string>("SecondaryEntityName");}}
  public ParameterCollection InputParameters{get{return V<ParameterCollection>("InputParameters");}}
  public ParameterCollection OutputParameters{get{return V<ParameterCollection>("OutputParameters");}}
  public ParameterCollection SharedVariables{get{return V<ParameterCollection>("SharedVariables");}}
  public Guid UserId{get{return V<Guid>("UserId");}}
  public Guid InitiatingUserId{get{return V<Guid>("InitiatingUserId");}}
  public Guid BusinessUnitId{get{return V<Guid>("BusinessUnitId");}}
  public Guid OrganizationId{get{return V<Guid>("OrganizationId");}}
  public string OrganizationName{get{return V<string>("OrganizationName");}}
  public Guid PrimaryEntityId{get{return V<Guid>("PrimaryEntityId");}}
  public EntityImageCollection PreEntityImages{get{return V<EntityImageCollection>("PreEntityImages");}}
  public EntityImageCollection PostEntityImages{get{return V<EntityImageCollection>("PostEntityImages");}}
  public EntityReference OwningExtension{get{return V<EntityReference>("OwningExtension");}}
  public Guid CorrelationId{get{return V<Guid>("CorrelationId");}}
  public bool IsExecutingOffline{get{return V<bool>("IsExecutingOffline");}}
  public bool IsOfflinePlayback{get{return V<bool>("IsOfflinePlayback");}}
  public bool IsInTransaction{get{return V<bool>("IsInTransaction");}}
  public Guid OperationId{get{return V<Guid>("OperationId");}}
  public DateTime OperationCreatedOn{get{return V<DateTime>("OperationCreatedOn");}}
  public int Stage{get{return V<int>("Stage");}}
  public IPluginExecutionContext ParentContext{get{return V<IPluginExecutionContext>("ParentContext");}}
  public Guid UserAzureActiveDirectoryObjectId{get{return V<Guid>("UserAzureActiveDirectoryObjectId");}}
  public Guid InitiatingUserAzureActiveDirectoryObjectId{get{return V<Guid>("InitiatingUserAzureActiveDirectoryObjectId");}}
  public Guid InitiatingUserApplicationId{get{return V<Guid>("InitiatingUserApplicationId");}}
  public Guid PortalsContactId{get{return V<Guid>("PortalsContactId");}}
  public bool IsPortalsClientCall{get{return V<bool>("IsPortalsClientCall");}}
  public Guid AuthenticatedUserId{get{return V<Guid>("AuthenticatedUserId");}}
  public EntityImageCollection[] PreEntityImagesCollection{get{return V<EntityImageCollection[]>("PreEntityImagesCollection");}}
  public EntityImageCollection[] PostEntityImagesCollection{get{return V<EntityImageCollection[]>("PostEntityImagesCollection");}}
#if PAQVILO_CONTEXT7
  public string InitiatingUserAgent{get{return V<string>("InitiatingUserAgent");}}
  public string EnvironmentId{get{return V<string>("EnvironmentId");}}
  public Guid TenantId{get{return V<Guid>("TenantId");}}
  public bool IsApplicationUser{get{return V<bool>("IsApplicationUser");}}
#endif
 }
#if PAQVILO_WORKFLOW
 sealed class WorkflowContext:LocalContext,IWorkflowContext {
  internal WorkflowContext(Dictionary<string,object> data,InvocationLease lease):base(data,lease){}
  public string StageName {get{return Stage==20?"PreOperation":"PostOperation";}}
  public int WorkflowCategory {get{Lease.Check();return 0;}}
  public int WorkflowMode {get{Lease.Check();return 1-Mode;}}
  IWorkflowContext IWorkflowContext.ParentContext {get{Lease.Check();return null;}}
 }

 // The trigger supplies a registered type and bound values only. Neither XAML nor VB is loaded by the worker.
 static void RunActivity(Type type,Dictionary<string,object> context,InvocationLease lease) {
  if(!typeof(System.Activities.CodeActivity).IsAssignableFrom(type))throw Unsupported("The registered type is not a CodeActivity.");
  var activity=(System.Activities.CodeActivity)Activator.CreateInstance(type);
  var invoker=new System.Activities.WorkflowInvoker(activity);
  invoker.Extensions.Add(new WorkflowContext(context,lease));
  invoker.Extensions.Add(new LocalServiceFactory(lease));
  invoker.Extensions.Add(new LocalTracing(lease));
  var inputs=new Dictionary<string,object>();
  foreach(var pair in (ParameterCollection)context["InputParameters"]) {
   var property=type.GetProperty(pair.Key);
   if(property==null || !typeof(System.Activities.InArgument).IsAssignableFrom(property.PropertyType))
    throw Unsupported("Unknown CodeActivity input "+pair.Key);
   var argumentType=property.PropertyType.GetGenericArguments()[0];
   var value=pair.Value;
   if(value!=null && !argumentType.IsInstanceOfType(value)){
    if(argumentType==typeof(Guid))value=Guid.Parse((string)value);
    else if(argumentType==typeof(Money))value=new Money(Convert.ToDecimal(value,CultureInfo.InvariantCulture));
    else if(argumentType==typeof(OptionSetValue))value=new OptionSetValue(Convert.ToInt32(value,CultureInfo.InvariantCulture));
    else if(argumentType==typeof(DateTime))value=DateTime.Parse((string)value,CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind);
    else value=Convert.ChangeType(value,argumentType,CultureInfo.InvariantCulture);
   }
   inputs.Add(pair.Key,value);
  }
  var outputs=(ParameterCollection)context["OutputParameters"];
  foreach(var pair in invoker.Invoke(inputs))outputs[pair.Key]=pair.Value;
 }
#endif
 sealed class Services:IServiceProvider {
  readonly Dictionary<string,object> Context;readonly InvocationLease Lease;
  public Services(Dictionary<string,object> context,InvocationLease lease){Context=context;Lease=lease;}
  public object GetService(Type type){Lease.Check();
   if(type.IsInterface&&typeof(IExecutionContext).IsAssignableFrom(type)&&type.IsAssignableFrom(typeof(LocalContext)))return ContextProxy(Context,Lease);
   if(type==typeof(ITracingService))return new LocalTracing(Lease);
   if(type==typeof(IOrganizationServiceFactory)||type==typeof(IServiceEndpointNotificationService))return new LocalServiceFactory(Lease);
   // ILogger, IFeatureControlService and IManagedIdentityService are concrete classes compiled only when the loaded SDK
   // declares them (older SDKs lack them). Every other type, including IEnvironmentVariableService and IOrganizationService,
   // is null (recorded native sandbox: GetService per type).
#if PAQVILO_LOGGER
   if(type==typeof(Microsoft.Xrm.Sdk.PluginTelemetry.ILogger))return new TelemetryLogger(Lease);
#endif
#if PAQVILO_FEATURE
   if(type==typeof(IFeatureControlService))return new FeatureControl(Lease);
#endif
#if PAQVILO_IDENTITY
   if(type==typeof(IManagedIdentityService))return new ManagedIdentity(Lease);
#endif
   return null;
  }
 }
 // The service objects the online sandbox hands out, with the native interface sets (sandbox 'services' block, both captures).
 // Calls a service makes to the organization are RPCs named after the interface method.
#if PAQVILO_FEATURE
 // Native PluginFeatureControlService: IFeatureControlService and IFeatureControlService2.
 sealed class FeatureControl:IFeatureControlService
#if PAQVILO_FEATURE2
  ,IFeatureControlService2
#endif
 {
  readonly InvocationLease Lease;public FeatureControl(InvocationLease lease){Lease=lease;}
  public object GetFeatureControl(string namespaceValue,string featureControlName,out Type featureControlType){featureControlType=null;return Rpc(Lease,"IFeatureControlService.GetFeatureControl",new object[]{namespaceValue,featureControlName},null);}
#if PAQVILO_FEATURE2
  public IDictionary<string,FeatureControlSetting> GetFeatureControlSettingsWithUserContext(string namespaceValue,IList<string> featureControlNames,IDictionary<string,string> userContext){return Rpc(Lease,"IFeatureControlService2.GetFeatureControlSettingsWithUserContext",new object[]{namespaceValue,featureControlNames==null?null:featureControlNames.ToArray(),userContext==null?null:userContext.ToDictionary(p=>p.Key,p=>(object)p.Value)},null) as IDictionary<string,FeatureControlSetting>;}
#endif
 }
#endif
#if PAQVILO_IDENTITY
 // Native ManagedIdentityServiceProvider: IManagedIdentityService and the platform's internal IInternalManagedIdentityService.
 sealed class ManagedIdentity:IManagedIdentityService,Microsoft.Xrm.Sdk.IInternalManagedIdentityService {
  readonly InvocationLease Lease;public ManagedIdentity(InvocationLease lease){Lease=lease;}
  public string AcquireToken(IEnumerable<string> scopes){return (string)Rpc(Lease,"IManagedIdentityService.AcquireToken",new object[]{scopes==null?null:scopes.ToArray()},null);}
  public string AcquireToken(Guid managedIdentityId,IEnumerable<string> scopes){return (string)Rpc(Lease,"IManagedIdentityService.AcquireToken",new object[]{managedIdentityId,scopes==null?null:scopes.ToArray()},null);}
 }
#endif
#if PAQVILO_LOGGER
 // Native SandboxPluginEmptyLogger: ILogger. Each entry goes to the local telemetry log, never to the plug-in trace log.
 sealed class TelemetryLogger:Microsoft.Xrm.Sdk.PluginTelemetry.ILogger {
  readonly InvocationLease Lease;public TelemetryLogger(InvocationLease lease){Lease=lease;}
  sealed class Scope:IDisposable {public void Dispose(){}}
  static string Template(string format,object[] args){if(format==null)return null;var index=0;return System.Text.RegularExpressions.Regex.Replace(format,"\\{[^{}]+\\}",hole=>args!=null&&index<args.Length?Convert.ToString(args[index++],CultureInfo.InvariantCulture):hole.Value);}
  void Send(string level,string message){Lease.Check();PaqviloPluginHost.Send(new {kind="telemetry",invocationId=Lease.Id,level=level,message=message});}
  void Write(string level,Exception exception,string text){Send(level,exception==null?text:text+" "+exception.GetType().FullName+": "+exception.Message);}
  void Write(string level,Exception exception,string format,object[] args){Write(level,exception,Template(format,args));}
  public IDisposable BeginScope<TState>(TState state){Lease.Check();return new Scope();}
  public IDisposable BeginScope(string messageFormat,params object[] args){Lease.Check();return new Scope();}
  public bool IsEnabled(Microsoft.Xrm.Sdk.PluginTelemetry.LogLevel logLevel){Lease.Check();return true;}
  public void Log<TState>(Microsoft.Xrm.Sdk.PluginTelemetry.LogLevel logLevel,Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,TState state,Exception exception,Func<TState,Exception,string> formatter){Write(logLevel.ToString(),exception,formatter==null?null:formatter(state,exception));}
  public void Log(Microsoft.Xrm.Sdk.PluginTelemetry.LogLevel logLevel,Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write(logLevel.ToString(),exception,message,args);}
  public void Log(Microsoft.Xrm.Sdk.PluginTelemetry.LogLevel logLevel,Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write(logLevel.ToString(),null,message,args);}
  public void Log(Microsoft.Xrm.Sdk.PluginTelemetry.LogLevel logLevel,Exception exception,string message,params object[] args){Write(logLevel.ToString(),exception,message,args);}
  public void Log(Microsoft.Xrm.Sdk.PluginTelemetry.LogLevel logLevel,string message,params object[] args){Write(logLevel.ToString(),null,message,args);}
  public void LogTrace(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write("Trace",exception,message,args);}
  public void LogTrace(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write("Trace",null,message,args);}
  public void LogTrace(Exception exception,string message,params object[] args){Write("Trace",exception,message,args);}
  public void LogTrace(string message,params object[] args){Write("Trace",null,message,args);}
  public void LogDebug(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write("Debug",exception,message,args);}
  public void LogDebug(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write("Debug",null,message,args);}
  public void LogDebug(Exception exception,string message,params object[] args){Write("Debug",exception,message,args);}
  public void LogDebug(string message,params object[] args){Write("Debug",null,message,args);}
  public void LogInformation(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write("Information",exception,message,args);}
  public void LogInformation(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write("Information",null,message,args);}
  public void LogInformation(Exception exception,string message,params object[] args){Write("Information",exception,message,args);}
  public void LogInformation(string message,params object[] args){Write("Information",null,message,args);}
  public void LogWarning(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write("Warning",exception,message,args);}
  public void LogWarning(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write("Warning",null,message,args);}
  public void LogWarning(Exception exception,string message,params object[] args){Write("Warning",exception,message,args);}
  public void LogWarning(string message,params object[] args){Write("Warning",null,message,args);}
  public void LogError(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write("Error",exception,message,args);}
  public void LogError(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write("Error",null,message,args);}
  public void LogError(Exception exception,string message,params object[] args){Write("Error",exception,message,args);}
  public void LogError(string message,params object[] args){Write("Error",null,message,args);}
  public void LogCritical(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,Exception exception,string message,params object[] args){Write("Critical",exception,message,args);}
  public void LogCritical(Microsoft.Xrm.Sdk.PluginTelemetry.EventId eventId,string message,params object[] args){Write("Critical",null,message,args);}
  public void LogCritical(Exception exception,string message,params object[] args){Write("Critical",exception,message,args);}
  public void LogCritical(string message,params object[] args){Write("Critical",null,message,args);}
  public void LogMetric(string metricName,long value){Send("Metric",metricName+"="+Convert.ToString(value,CultureInfo.InvariantCulture));}
  public void LogMetric(string metricName,IDictionary<string,string> metricDimensions,long value){Send("Metric",metricName+"="+Convert.ToString(value,CultureInfo.InvariantCulture));}
  public void AddCustomProperty(string propertyName,string propertyValue){Send("Property",propertyName+"="+propertyValue);}
  public void Execute(string activityName,Action action,IEnumerable<KeyValuePair<string,string>> additionalCustomProperties){Lease.Check();action();}
  public System.Threading.Tasks.Task ExecuteAsync(string activityName,Func<System.Threading.Tasks.Task> action,IEnumerable<KeyValuePair<string,string>> additionalCustomProperties){Lease.Check();return action();}
 }
#endif
 // Concrete service objects with the public SDK interfaces the online sandbox objects implement (native corpus
 // 'services': ITracingService; the factory adds IClusterServiceFactory, IProxyTypesAssemblyProvider,
 // IServiceEndpointNotificationService and IDisposable; the service adds IClusterService).
 sealed class LocalTracing:ITracingService {
  readonly InvocationLease Lease;public LocalTracing(InvocationLease lease){Lease=lease;}
  public void Trace(string format,params object[] args){Lease.Check();Send(new {kind="trace",invocationId=Lease.Id,message=format!=null&&(args==null||args.Length==0)?format:String.Format(CultureInfo.InvariantCulture,format,args)});}
 }
 sealed class LocalServiceFactory:IOrganizationServiceFactory,IProxyTypesAssemblyProvider,IServiceEndpointNotificationService,IDisposable
#if PAQVILO_CONTEXT7
  ,IClusterServiceFactory
#endif
 {
  readonly InvocationLease Lease;public LocalServiceFactory(InvocationLease lease){Lease=lease;}
  // The assembly of the early-bound classes a service created afterwards answers with; unset, the plug-in assembly when it
  // carries ProxyTypesAssemblyAttribute.
  public Assembly ProxyTypesAssembly{get;set;}
  public IOrganizationService CreateOrganizationService(Guid? userId){Lease.Check();return new LocalOrganizationService(Lease,userId,ProxyTypes.Of(ProxyTypesAssembly,Lease.Plugin));}
#if PAQVILO_CONTEXT7
  public IClusterService CreateClusterService(Guid? userId){Lease.Check();return new LocalOrganizationService(Lease,userId,ProxyTypes.Of(ProxyTypesAssembly,Lease.Plugin));}
#endif
  // Posts the execution context to the registered service endpoint (Azure-aware plug-in) and returns its answer.
  public string Execute(EntityReference serviceEndpoint,IExecutionContext context){Lease.Check();if(serviceEndpoint==null||context==null)throw new ArgumentNullException(serviceEndpoint==null?"serviceEndpoint":"context");return (string)Rpc(Lease,"IServiceEndpointNotificationService.Execute",new object[]{serviceEndpoint,RemoteContextJson(context)},null);}
  // The RemoteExecutionContext a service endpoint receives, serialized as the platform posts it (DataContractJsonSerializer).
  static string RemoteContextJson(IExecutionContext context){var serializer=new System.Runtime.Serialization.Json.DataContractJsonSerializer(typeof(RemoteExecutionContext),new[]{typeof(Entity),typeof(EntityReference),typeof(EntityCollection),typeof(EntityReferenceCollection),typeof(OptionSetValue),typeof(OptionSetValueCollection),typeof(Money),typeof(AliasedValue),typeof(Relationship),typeof(ColumnSet),typeof(QueryExpression),typeof(QueryByAttribute),typeof(FetchExpression),typeof(BooleanManagedProperty),typeof(Guid[]),typeof(string[]),typeof(int[]),typeof(EntityImageCollection)});using(var stream=new MemoryStream()){serializer.WriteObject(stream,Remote(context,0));return System.Text.Encoding.UTF8.GetString(stream.ToArray());}}
  static T Try<T>(Func<T> read){try{return read();}catch(NotSupportedException){return default(T);}}
  static RemoteExecutionContext Remote(IExecutionContext c,int depth){
   var r=new RemoteExecutionContext{Mode=c.Mode,IsolationMode=c.IsolationMode,Depth=c.Depth,MessageName=c.MessageName,PrimaryEntityName=c.PrimaryEntityName,RequestId=Try(()=>c.RequestId),SecondaryEntityName=Try(()=>c.SecondaryEntityName),UserId=c.UserId,InitiatingUserId=c.InitiatingUserId,BusinessUnitId=c.BusinessUnitId,OrganizationId=c.OrganizationId,OrganizationName=Try(()=>c.OrganizationName),PrimaryEntityId=c.PrimaryEntityId,OwningExtension=Try(()=>c.OwningExtension),CorrelationId=c.CorrelationId,IsExecutingOffline=Try(()=>c.IsExecutingOffline),IsOfflinePlayback=Try(()=>c.IsOfflinePlayback),IsInTransaction=c.IsInTransaction,OperationId=c.OperationId,OperationCreatedOn=c.OperationCreatedOn};
   foreach(var p in c.InputParameters)r.InputParameters[p.Key]=p.Value;foreach(var p in c.OutputParameters)r.OutputParameters[p.Key]=p.Value;foreach(var p in c.SharedVariables)r.SharedVariables[p.Key]=p.Value;foreach(var p in c.PreEntityImages)r.PreEntityImages[p.Key]=p.Value;foreach(var p in c.PostEntityImages)r.PostEntityImages[p.Key]=p.Value;
   var plugin=c as IPluginExecutionContext;if(plugin!=null){r.Stage=plugin.Stage;var parent=Try(()=>plugin.ParentContext);if(parent!=null&&depth<8)r.ParentContext=Remote(parent,depth+1);}
   var identity=c as IPluginExecutionContext2;if(identity!=null){r.UserAzureActiveDirectoryObjectId=Try(()=>identity.UserAzureActiveDirectoryObjectId);r.InitiatingUserAzureActiveDirectoryObjectId=Try(()=>identity.InitiatingUserAzureActiveDirectoryObjectId);}
   return r;
  }
  public void Dispose(){}
 }
 // The early-bound table classes of one assembly (pac modelbuilder, CrmSvcUtil). The rows an organization service answers
 // become instances of them, as Entity.ToEntity<T> builds one, so that LINQ over a generated class and a cast work. The
 // execution context stays late-bound (Learn, Write a plug-in). A table without a class stays Entity.
 sealed class ProxyTypes {
  static readonly Dictionary<Assembly,ProxyTypes> Known=new Dictionary<Assembly,ProxyTypes>();
  readonly Dictionary<string,Func<Entity,Entity>> Classes=new Dictionary<string,Func<Entity,Entity>>(StringComparer.Ordinal);
  public static ProxyTypes Of(Assembly configured,Assembly plugin){
   var assembly=configured??(plugin!=null&&plugin.IsDefined(typeof(Microsoft.Xrm.Sdk.Client.ProxyTypesAssemblyAttribute),false)?plugin:null);if(assembly==null)return null;
   lock(Known){ProxyTypes known;if(!Known.TryGetValue(assembly,out known))Known[assembly]=known=new ProxyTypes(assembly);return known;}
  }
  ProxyTypes(Assembly assembly){
   Type[] types;try{types=assembly.GetTypes();}catch(ReflectionTypeLoadException error){types=error.Types.Where(t=>t!=null).ToArray();}
   var convert=typeof(Entity).GetMethod("ToEntity");
   foreach(var type in types){
    if(type.IsAbstract||type.ContainsGenericParameters||!type.IsSubclassOf(typeof(Entity))||type.GetConstructor(Type.EmptyTypes)==null)continue;
    var name=type.GetCustomAttributes(typeof(Microsoft.Xrm.Sdk.Client.EntityLogicalNameAttribute),false).Cast<Microsoft.Xrm.Sdk.Client.EntityLogicalNameAttribute>().Select(a=>a.LogicalName).FirstOrDefault();
    if(String.IsNullOrEmpty(name)||Classes.ContainsKey(name))continue;
    Classes[name]=(Func<Entity,Entity>)Delegate.CreateDelegate(typeof(Func<Entity,Entity>),convert.MakeGenericMethod(type));
   }
  }
  public object Typed(object value){
   var row=value as Entity;if(row!=null)return Row(row);
   var rows=value as EntityCollection;if(rows!=null){for(var i=0;i<rows.Entities.Count;i++)rows.Entities[i]=Row(rows.Entities[i]);return rows;}
   var response=value as OrganizationResponse;if(response!=null){foreach(var key in response.Results.Keys.ToArray())response.Results[key]=Typed(response.Results[key]);return response;}
   var items=value as ExecuteMultipleResponseItemCollection;if(items!=null){foreach(var item in items)Typed(item.Response);return items;}
   var responses=value as OrganizationResponseCollection;if(responses!=null){foreach(var item in responses)Typed(item);return responses;}
   return value;
  }
  // The rows inside a row too: generated properties cast its related rows and its row lists.
  Entity Row(Entity row){
   if(row==null)return null;
   foreach(var related in row.RelatedEntities)Typed(related.Value);
   foreach(var attribute in row.Attributes)if(attribute.Value is EntityCollection)Typed(attribute.Value);
   Func<Entity,Entity> convert;return Classes.TryGetValue(row.LogicalName??"",out convert)?convert(row):row;
  }
 }
 sealed class LocalOrganizationService:IOrganizationService
#if PAQVILO_CONTEXT7
  ,IClusterService
#endif
 {
  readonly InvocationLease Lease;readonly Guid? User;readonly ProxyTypes Proxies;
  public LocalOrganizationService(InvocationLease lease,Guid? user,ProxyTypes proxies){Lease=lease;User=user;Proxies=proxies;}
  object Call(string method,object[] args){var answer=Rpc(Lease,method,args,User);return Proxies==null?answer:Proxies.Typed(answer);}
  public Guid Create(Entity entity){return (Guid)Call("Create",new object[]{entity});}
  public Entity Retrieve(string entityName,Guid id,ColumnSet columnSet){return (Entity)Call("Retrieve",new object[]{entityName,id,columnSet});}
  public void Update(Entity entity){Call("Update",new object[]{entity});}
  public void Delete(string entityName,Guid id){Call("Delete",new object[]{entityName,id});}
  // Execute sends a request as its name and parameters: an early-bound class the plug-in declares itself (a generated custom
  // API request) travels as the OrganizationRequest it derives from, as the SDK serializes it.
  // The response class follows the request class (recorded native sdkSurface): a typed request (WhoAmIRequest) answers its
  // typed response (WhoAmIResponse), a generic OrganizationRequest the base OrganizationResponse; ExecuteMultiple and
  // ExecuteTransaction items follow their own requests.
  public OrganizationResponse Execute(OrganizationRequest request){var sent=request;if(request!=null&&request.GetType()!=typeof(OrganizationRequest)&&request.GetType()!=RequestType(request.RequestName))sent=new OrganizationRequest(request.RequestName){Parameters=request.Parameters,RequestId=request.RequestId};var response=Shaped(sent,(OrganizationResponse)Call("Execute",new object[]{sent}));var requests=sent==null?null:sent.Parameters.Contains("Requests")?sent.Parameters["Requests"] as OrganizationRequestCollection:null;if(requests!=null&&response!=null&&response.Results.Contains("Responses")){var items=response.Results["Responses"] as ExecuteMultipleResponseItemCollection;if(items!=null){foreach(var item in items)if(item.Response!=null&&item.RequestIndex>=0&&item.RequestIndex<requests.Count)item.Response=Shaped(requests[item.RequestIndex],item.Response);}var answers=response.Results["Responses"] as OrganizationResponseCollection;if(answers!=null)for(var i=0;i<answers.Count&&i<requests.Count;i++)answers[i]=Shaped(requests[i],answers[i]);}return response;}
  static OrganizationResponse Shaped(OrganizationRequest request,OrganizationResponse response){if(request==null||response==null||request.GetType()!=typeof(OrganizationRequest)||response.GetType()==typeof(OrganizationResponse))return response;var plain=new OrganizationResponse{ResponseName=response.ResponseName};foreach(var entry in response.Results)plain.Results[entry.Key]=entry.Value;return plain;}
  public void Associate(string entityName,Guid entityId,Relationship relationship,EntityReferenceCollection relatedEntities){Call("Associate",new object[]{entityName,entityId,relationship,relatedEntities});}
  public void Disassociate(string entityName,Guid entityId,Relationship relationship,EntityReferenceCollection relatedEntities){Call("Disassociate",new object[]{entityName,entityId,relationship,relatedEntities});}
  public EntityCollection RetrieveMultiple(QueryBase query){return (EntityCollection)Call("RetrieveMultiple",new object[]{query});}
 }
 // PROCESS_BASIC_INFORMATION: pointer-sized fields on both 32-bit and 64-bit hosts.
 [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]struct BasicInformation{public IntPtr ExitStatus,PebBaseAddress,AffinityMask,BasePriority,UniqueProcessId,InheritedFromUniqueProcessId;}
 [System.Runtime.InteropServices.DllImport("ntdll.dll")]static extern int NtQueryInformationProcess(IntPtr process,int informationClass,ref BasicInformation information,int length,out int returned);
 // The PID that created this host (ProcessBasicInformation): independent of wall-clock creation times.
 static long WindowsCreatorId(){var info=new BasicInformation();int returned;using(var self=Process.GetCurrentProcess())return NtQueryInformationProcess(self.Handle,0,ref info,System.Runtime.InteropServices.Marshal.SizeOf(typeof(BasicInformation)),out returned)==0?info.InheritedFromUniqueProcessId.ToInt64():-1;}
#if PAQVILO_CORECLR
 [System.Runtime.InteropServices.DllImport("libc",EntryPoint="getppid")]static extern int MacParentProcessId();
 // Modern .NET on macOS and Linux: the parent the dotnet command was started by (it runs the host in its own process).
 // Linux reads /proc/self/stat (field 4, after the parenthesised command name, which may itself contain spaces or
 // parentheses); macOS asks libSystem. Both are independent of wall-clock creation times.
 static long CreatorId(){if(OperatingSystem.IsWindows())return WindowsCreatorId();if(OperatingSystem.IsLinux()){var stat=File.ReadAllText("/proc/self/stat");var fields=stat.Substring(stat.LastIndexOf(')')+2).Split(' ');return Int64.Parse(fields[1],CultureInfo.InvariantCulture);}return MacParentProcessId();}
#else
 static long CreatorId(){return WindowsCreatorId();}
#endif
#if PAQVILO_CORECLR
 // The default code page, and the encodings the .NET Framework lists but modern .NET only reads by code page or name.
 sealed class SandboxEncodings:System.Text.EncodingProvider{
  static readonly int[] Unlisted={10003,10008,38598,50220,50221,50222,50225,50227,51932,51936,51949,52936,54936,57002,57003,57004,57005,57006,57007,57008,57009,57010,57011};
  public override System.Text.Encoding GetEncoding(int codepage){return codepage==0?System.Text.Encoding.GetEncoding(1252):null;}
  public override System.Text.Encoding GetEncoding(string name){return null;}
  public override IEnumerable<System.Text.EncodingInfo> GetEncodings(){return Unlisted.Select(page=>{var encoding=System.Text.Encoding.GetEncoding(page);return new System.Text.EncodingInfo(this,page,encoding.WebName,encoding.EncodingName);});}
 }
 // Modern .NET puts every assembly beside the host on its default load path, the runtime's copy of the plug-in included.
 // As .NET Framework's LoadFrom does, the plug-in loads from the path it is given (its execution snapshot) while every
 // assembly it references binds through the default context: the SDK and dependencies of the verified runtime.
 sealed class PluginLoadContext:System.Runtime.Loader.AssemblyLoadContext{protected override Assembly Load(AssemblyName name){return null;}}
 static readonly Dictionary<string,Assembly> Plugins=new Dictionary<string,Assembly>(StringComparer.Ordinal);
 static Assembly LoadPlugin(string file){var full=Path.GetFullPath(file);lock(Plugins){Assembly loaded;if(!Plugins.TryGetValue(full,out loaded))Plugins[full]=loaded=new PluginLoadContext().LoadFromAssemblyPath(full);return loaded;}}
#else
 // UnsafeLoadFrom: LoadFrom refuses a file on a share whose server name has a dot, which Windows counts as the Internet.
 // The file is a verified copy of an assembly the project already trusts.
 static Assembly LoadPlugin(string file){return Assembly.UnsafeLoadFrom(file);}
#endif
 // The simple names of the assemblies of a pluginSandboxAssemblies folder: a reference to one binds its exact version only.
 static volatile string[] ExactVersions=new string[0];
 // The simple names of the files a plug-in package supplies: a reference to one binds it whatever its version is.
 static volatile string[] AnyVersions=new string[0];
 // The sandbox takes the file <assembly name>.dll beside the plug-in and ignores the version, also for a strong name and a
 // reference that is newer than the file (recorded 2026-12-23, two runs). .NET Framework binds a strong-named reference to its
 // exact version, and modern .NET refuses a file that is older than the reference. Any other file the host supplies (the SDK
 // among them) serves older references only: how the sandbox answers a newer one was not recorded.
 // This event is raised only for a reference .NET could not bind itself. On .NET Framework a configuration file applies before
 // it. The host's own (plugin-clr.mjs writeSdkRedirects) names the SDK only: a redirect of every assembly would put a package's
 // System.Net.Http, which can have its own transport, in place of the one the HTTP check covers.
 //
 // A file of the package also wins over a handler of the plug-in that is there already: the sandbox asks the handler only for
 // an assembly the package does not have (recorded 2026-12-24, two runs: the package's file older or newer than the copy).
 // For any other file the host is the last resort: a plug-in that embeds an assembly keeps getting that copy.
 // .NET asks the handlers in the order they were added, and a plug-in can add one at any time, so each one is asked from
 // here first. Only the field of the event lists them.
#if PAQVILO_CORECLR
 static readonly FieldInfo Handlers=typeof(System.Runtime.Loader.AssemblyLoadContext).GetField("AssemblyResolve",BindingFlags.NonPublic|BindingFlags.Static);
#else
 static readonly FieldInfo Handlers=typeof(AppDomain).GetField("_AssemblyResolve",BindingFlags.NonPublic|BindingFlags.Instance);
#endif
 static readonly ResolveEventHandler LastResort=ResolveSupplied;
 static Assembly ResolveSupplied(object sender,ResolveEventArgs request){
  var packaged=Packaged(request.Name);if(packaged!=null)return packaged;
  try{foreach(ResolveEventHandler handler in ((Delegate)Handlers.GetValue(AppDomain.CurrentDomain)).GetInvocationList()){var own=handler==LastResort?null:handler(sender,request);if(own!=null)return own;}}
  // As in .NET Framework, no other handler is asked after one that throws, and its exception is the reason of the failure.
  catch(Exception){var supplied=Supplied(request.Name);if(supplied==null)throw;return supplied;}
  return Supplied(request.Name);
 }
 static Assembly Packaged(string name){
  AssemblyName wanted;try{wanted=new AssemblyName(name);}catch(Exception){return null;}
  if(!Listed(AnyVersions,wanted))return null;
  // The plug-in may still have a copy of a file whose path is too long for .NET Framework.
  try{return Supplied(name);}catch(DependencyPathTooLong){return null;}
 }
 static bool Listed(string[] names,AssemblyName wanted){return names.Contains(wanted.Name,StringComparer.OrdinalIgnoreCase);}
 static Assembly Supplied(string name){
  // Type.GetType and Assembly.Load take any text. The host has no file for one that is no assembly name or no file name.
  AssemblyName wanted;try{wanted=new AssemblyName(name);}catch(Exception){return null;}
  if(wanted.Name.IndexOfAny(Path.GetInvalidFileNameChars())>=0)return null;
  var file=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,wanted.Name+".dll");AssemblyName found;
#if !PAQVILO_CORECLR
  // .NET Framework finds no assembly at a path of 260 characters or more. Only a reference that is used gets here.
  if(file.Length>=260&&Directory.GetFiles(AppDomain.CurrentDomain.BaseDirectory).Contains(file,StringComparer.OrdinalIgnoreCase))throw new DependencyPathTooLong("Could not load "+wanted.Name+".dll: its path is "+file.Length+" characters long. Use a shorter project or cache path.");
#endif
  if(wanted.Version==null||Listed(ExactVersions,wanted))return null;
  try{found=AssemblyName.GetAssemblyName(file);}catch(Exception){return null;}
  // The same version again is the load below that failed: it must not start another one.
  if(found.Version==wanted.Version||found.Version<wanted.Version&&!Listed(AnyVersions,wanted)||Token(found)!=Token(wanted))return null;
  // After a null reference in a handler, a caught one included, .NET Framework ignores the answer. Another exception that is
  // thrown and caught lifts that.
  try{throw new FileNotFoundException();}catch(FileNotFoundException){}
  return Assembly.Load(found);
 }
 static string Token(AssemblyName name){return BitConverter.ToString(name.GetPublicKeyToken()??new byte[0]);}
 static EntityImageCollection Images(object value){var result=new EntityImageCollection();foreach(var pair in Map(value))result[pair.Key]=(Entity)Decode(pair.Value);return result;}
 public static int Main(string[] args){
  // A trailing `--label <text>` names the host in a debugger's process picker; the host ignores its value.
  if(args.Length>=2&&args[args.Length-2]=="--label")System.Array.Resize(ref args,args.Length-2);
  // An owned host binds a running parent process, not just a PID, and exits when its input closes: only the parent holds
  // the input's write end, so an abrupt parent death ends the host even while plugin threads still run.
  if(args.Length==2&&args[0]=="--process-start"){int id;if(!Int32.TryParse(args[1],out id)||id<=0)return 73;try{using(var parent=Process.GetProcessById(id))Console.Write(parent.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture));return 0;}catch{return 73;}}
  // `--parent <pid>` alone: the PID must be the process that created this host. `--parent-start <ticks>` names the
  // parent by its start time instead. Either way the parent must still be running.
  bool persistent=args.Length>0&&args[0]=="--persistent";int offset=persistent?1:0;bool named=args.Length==offset+4&&args[offset+2]=="--parent-start";
  if((args.Length!=offset+2&&!named)||args[offset]!="--parent")return 73;
  int parentId;long parentStart=0;if(!Int32.TryParse(args[offset+1],out parentId)||parentId<=0||(named&&(!Int64.TryParse(args[offset+3],out parentStart)||parentStart<=0)))return 73;
  try{using(var owner=Process.GetProcessById(parentId)){if(named?owner.StartTime.ToUniversalTime().Ticks!=parentStart:CreatorId()!=parentId)return 74;if(owner.HasExited)return 74;}}catch{return 74;}
#if PAQVILO_CORECLR
  // The .NET Framework reads every Windows code page (Encoding.GetEncoding(1252), "iso-8859-1" and the rest); modern .NET
  // only after its code pages provider is registered. Code page 0 is the sandbox's, 1252.
  System.Text.Encoding.RegisterProvider(new SandboxEncodings());
  System.Text.Encoding.RegisterProvider(System.Text.CodePagesEncodingProvider.Instance);
#endif
  Input=new StreamReader(Console.OpenStandardInput(),new System.Text.UTF8Encoding(false));Output=new StreamWriter(Console.OpenStandardOutput(),new System.Text.UTF8Encoding(false));Console.SetOut(TextWriter.Null);Console.SetError(TextWriter.Null);
  AppDomain.CurrentDomain.AssemblyResolve+=LastResort;
#if PAQVILO_CORECLR
  AppDomain.CurrentDomain.FirstChanceException+=WordNotFound;
#endif
  SandboxCulture();InstallOutboundPolicy();SequentialGuids();Send(new {kind="ready"});
  // The reader routes SDK answers to their waiting callers and runs every invocation on its own thread, so a nested Execute
  // enters this process while its caller waits in an SDK call (native depth: nested steps run on the same worker process).
  // Exit, not return: a foreground thread the plug-in started would keep the process alive after Main returns.
  while(true){var line=Input.ReadLine();if(line==null)Environment.Exit(0);var message=Map(Json.DeserializeObject(line));if(Str(message,"kind")=="rpc-answer"){Answer(message);continue;}new Thread(()=>ExecuteLine(message)){IsBackground=true}.Start();}
 }
 // OrganizationServiceContext.SaveChanges gives a new row without an id one from rpcrt4.dll, which only Windows has. The
 // SDK asks its own delegate first when one is set. An SDK without that field keeps the native call.
 static void SequentialGuids(){
#if PAQVILO_CORECLR
  if(OperatingSystem.IsWindows())return;
  var source=typeof(Microsoft.Xrm.Sdk.Client.OrganizationServiceContext).GetField("SequentialGuidOverride",BindingFlags.NonPublic|BindingFlags.Static);
  if(source!=null&&typeof(Delegate).IsAssignableFrom(source.FieldType)&&source.GetValue(null)==null)source.SetValue(null,Delegate.CreateDelegate(source.FieldType,typeof(Guid).GetMethod("NewGuid"),false));
#endif
 }
 // The online sandbox runs plug-ins in en-US and UTC (native sandbox body.sandbox, both captures: culture and uiCulture en-US,
 // timeZone UTC, utcOffsetMinutes 0). Threads the plug-in starts inherit the default cultures.
 // Applied once, when Main starts serving (not by the type initializer, which tools that call the host's helpers run too).
 static CultureInfo SandboxEnUs;
 static void SandboxCulture(){InstallSandboxCultures();var culture=SandboxEnUs??(SandboxEnUs=CultureInfo.GetCultureInfo("en-US"));if(!SandboxCultureNames.ContainsKey("en-US"))throw new InvalidOperationException("The CLR host cannot apply the sandbox cultures to this .NET runtime.");CultureInfo.DefaultThreadCurrentCulture=culture;CultureInfo.DefaultThreadCurrentUICulture=culture;Thread.CurrentThread.CurrentCulture=culture;Thread.CurrentThread.CurrentUICulture=culture;PinUtc();}
 // The cultures of the Dataverse sandbox: every culture's number and date formats as a sandbox probe recorded them
 // (mirage/lib/clr-sandbox-cultures.json, written beside the host). ICU (modern .NET on macOS and Linux) and newer Windows
 // releases differ in most cultures (en-US: two decimal digits, not three; a negative amount of money in parentheses; the
 // pattern lists). CultureInfo.GetCultureInfo (by name or LCID) and the current culture answer the sandbox's number and
 // date formats; on macOS and Linux new CultureInfo(...) and CreateSpecificCulture also answer its date formats and names.
 // The number formats of a new instance come from ICU or Windows every time, which the host cannot change. A culture the
 // local data lacks stays unknown; one whose default calendar differs keeps its local date formats.
 // A culture takes the sandbox's values when it is first looked up: building all of them takes seconds.
 // A host uses a few of the 858 cultures, so the table is read on demand. The constructor goes through the file once and
 // notes where `properties`, each value and each culture's row begin and end; it builds no value. The serializer then reads
 // `properties` and, when a culture is looked up, its row and the values that row names, so a value reads as before.
 // The serializer needs 22 to 35 ms to build the whole table, which every host start would pay.
 sealed class CultureTable {readonly string text;readonly string[] Properties,decoded;readonly long[] values;readonly Dictionary<string,long> rows;
  public CultureTable(){
   text=File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"paqvilo-sandbox-cultures.json"),System.Text.Encoding.UTF8);
   long properties=-1;List<long> found=null;Dictionary<string,long> names=null;int at=0,start;char c;
   // An empty file and another root than an object have no sections, as an object without them.
   while(at<text.Length&&Blank(text[at]))at++;
   if(at==text.Length){}else if(text[at]!='{')Skip(ref at,0);
   else{at++;if(Peek(ref at)=='}')at++;else for(;;){
    var key=Name(ref at);start=at;
    if(key=="properties"){Skip(ref at,1);properties=Span(start,at);}
    else if(key=="values"){
     found=new List<long>(4096);
     // Another value than a list is refused as it was: by the cast of what the serializer reads.
     if(text[at]!='['){Skip(ref at,1);((IEnumerable)Json.DeserializeObject(text.Substring(start,at-start))).Cast<string>().ToArray();}
     else{at++;if(Peek(ref at)==']')at++;else for(;;){
      c=Peek(ref at);start=at;Skip(ref at,2);
      if(c!='"'&&!(at-start==4&&String.CompareOrdinal(text,start,"null",0,4)==0))throw new InvalidCastException("A value of the sandbox culture table is not a string.");
      found.Add(Span(start,at));c=Peek(ref at);at++;if(c==']')break;if(c!=',')throw Malformed(at-1);
     }}
    }else if(key=="cultures"){
     // As for the root: another value than an object has no cultures.
     names=new Dictionary<string,long>();
     if(text[at]!='{')Skip(ref at,1);
     else{at++;if(Peek(ref at)=='}')at++;else for(;;){
      var name=Name(ref at);start=at;Skip(ref at,2);names[name]=Span(start,at);
      c=Peek(ref at);at++;if(c=='}')break;if(c!=',')throw Malformed(at-1);
     }}
    }else Skip(ref at,1);
    c=Peek(ref at);at++;if(c=='}')break;if(c!=',')throw Malformed(at-1);
   }}
   for(;at<text.Length;at++)if(!Blank(text[at]))throw Malformed(at);
   if(properties<0||found==null||names==null)throw new KeyNotFoundException("The sandbox culture table lacks "+(properties<0?"properties":found==null?"values":"cultures")+".");
   Properties=((IEnumerable)Json.DeserializeObject(Slice(properties))).Cast<string>().ToArray();values=found.ToArray();decoded=new string[values.Length];
   rows=new Dictionary<string,long>(names,StringComparer.OrdinalIgnoreCase);
  }
  // Where a value begins and ends in the text.
  static long Span(int start,int end){return ((long)start<<32)|(uint)end;}
  string Slice(long span){var start=(int)(span>>32);return text.Substring(start,(int)span-start);}
  static bool Blank(char c){return c==' '||c=='\n'||c=='\r'||c=='\t';}
  Exception Malformed(int at){return new ArgumentException("The sandbox culture table (paqvilo-sandbox-cultures.json) is not valid JSON at character "+at+".");}
  // The next character that is not white space.
  char Peek(ref int at){for(;at<text.Length;at++)if(!Blank(text[at]))return text[at];throw Malformed(at);}
  // Goes past a value without building it. It checks the nesting, the separators and where strings end; the serializer
  // checks the rest of a value when it reads it. White space and the order of the members do not matter.
  void Skip(ref int at,int depth){
   var c=Peek(ref at);
   // A string ends at the first quote that an even number of backslashes precedes.
   if(c=='"'){for(;;){at=text.IndexOf('"',at+1);if(at<0)throw Malformed(text.Length);var escapes=0;while(text[at-1-escapes]=='\\')escapes++;at++;if((escapes&1)==0)return;at--;}}
   if(c=='['||c=='{'){
    if(depth>=64)throw Malformed(at);
    // A culture's row, whole numbers with a comma between each two, ends at its first bracket.
    if(c=='['){var end=text.IndexOf(']',at+1);if(end>0&&Numbers(at+1,end)){at=end+1;return;}}
    var close=c=='['?']':'}';at++;if(Peek(ref at)==close){at++;return;}
    for(;;){
     if(close=='}'){if(Peek(ref at)!='"')throw Malformed(at);Skip(ref at,depth+1);if(Peek(ref at)!=':')throw Malformed(at);at++;}
     Skip(ref at,depth+1);c=Peek(ref at);at++;if(c==close)return;if(c!=',')throw Malformed(at-1);
    }
   }
   var start=at;while(at<text.Length&&(Char.IsLetterOrDigit(text[at])||text[at]=='-'||text[at]=='+'||text[at]=='.'))at++;if(at==start)throw Malformed(at);
  }
  // Whether the text from..to is whole numbers with one comma between each two.
  bool Numbers(int from,int to){
   bool expected=true,inside=false;
   for(;from<to;from++){
    var c=text[from];
    if(c>='0'&&c<='9'){if(!inside){if(!expected)return false;inside=true;expected=false;}}
    else if(c==','){if(expected)return false;expected=true;inside=false;}
    else if(Blank(c))inside=false;
    else return false;
   }
   return !expected;
  }
  // A string as the serializer reads it; one without an escape is its own text.
  string Text(int start,int end){return text.IndexOf('\\',start,end-start)<0?text.Substring(start+1,end-start-2):(string)Json.DeserializeObject(text.Substring(start,end-start));}
  // The name of a member and its colon; `at` is then at the member's value.
  string Name(ref int at){if(Peek(ref at)!='"')throw Malformed(at);var start=at;Skip(ref at,0);var name=Text(start,at);if(Peek(ref at)!=':')throw Malformed(at);at++;Peek(ref at);return name;}
  // A value is read when a culture first names it. Two threads may read one value at once: both get the same text.
  string Value(int index){var known=decoded[index];if(known!=null)return known;var span=values[index];var start=(int)(span>>32);return text[start]=='"'?decoded[index]=Text(start,(int)span):null;}
  // The recorded values of a culture, or null; `dates` tells whether the local culture has the same default calendar.
  public Dictionary<string,string> Data(CultureInfo local,out bool dates){dates=false;long entry;if(!rows.TryGetValue(local.Name,out entry))return null;var row=((IEnumerable)Json.DeserializeObject(Slice(entry))).Cast<object>().Select(Convert.ToInt32).ToArray();dates=local.Calendar.GetType().Name==Value(row[1]);var data=new Dictionary<string,string>();for(int i=0;i<Properties.Length;i++)data[Properties[i]]=Value(row[i+2]);return data;}
 }
 static CultureTable Cultures;
 // The cultures looked up so far.
 static readonly System.Collections.Concurrent.ConcurrentDictionary<string,bool> SandboxCultureNames=new System.Collections.Concurrent.ConcurrentDictionary<string,bool>();
 /// The read-only culture CultureInfo.GetCultureInfo answers for a key (a name or an LCID), or null for an unknown one.
 static CultureInfo SandboxCultureOf(object key){
  CultureInfo local;try{local=key is int?new CultureInfo((int)key,false):new CultureInfo((string)key,false);}catch(ArgumentException){return null;}
  bool dates;var data=Cultures.Data(local,out dates);if(data==null)return CultureInfo.ReadOnly(local);
  try{
   SetFormat(local.NumberFormat,data,"nf.");
   if(dates){foreach(var c in "dDtTy")local.DateTimeFormat.SetAllDateTimePatterns(Patterns(data["all."+c]),c);SetFormat(local.DateTimeFormat,data,"df.");}
  }catch(Exception cause){throw new InvalidOperationException("The CLR host cannot apply the sandbox culture "+local.Name+": "+cause.Message,cause);}
  SandboxCultureNames[local.Name]=true;return CultureInfo.ReadOnly(local);
 }
 // CultureInfo.GetCultureInfo answers from two caches (by lower-case name, by LCID) before it builds a culture: the host's
 // own caches build the sandbox's culture on the first lookup. CultureInfo.ClearCachedData drops them, so they are placed
 // again before each invocation, one invocation at a time: a nested one starts while its caller runs.
 static readonly object CulturesGate=new object();
 static void InstallSandboxCultures(){lock(CulturesGate)PlaceSandboxCultures();}
 static void PlaceSandboxCultures(){
  if(Cultures==null)Cultures=new CultureTable();
#if PAQVILO_CORECLR
  PlaceCache(typeof(CultureInfo),"s_cachedCulturesByName",(cache,key)=>{var culture=SandboxCultureOf(key);if(culture!=null)cache[key]=culture;});
  PlaceCache(typeof(CultureInfo),"s_cachedCulturesByLcid",(cache,key)=>{var culture=SandboxCultureOf(key);if(culture!=null)cache[key]=culture;});
  // The data every new CultureInfo of a name shares; a key that ends with * is the data without the user's overrides.
  PlaceCache(typeof(CultureInfo).Assembly.GetType("System.Globalization.CultureData"),"s_cachedCultures",(cache,key)=>{var name=(string)key;CultureInfo culture;try{culture=new CultureInfo(name.TrimEnd('*'),!name.EndsWith('*'));}catch(ArgumentException){return;}bool dates;var data=Cultures.Data(culture,out dates);if(dates)PatchCultureData(culture,data);});
 }
 static readonly Dictionary<string,object> PlacedCaches=new Dictionary<string,object>();
 static void PlaceCache(Type type,string name,Action<IDictionary,object> build){
  var field=type==null?null:type.GetField(name,BindingFlags.NonPublic|BindingFlags.Static);if(field==null)throw new InvalidOperationException("The CLR host cannot find the culture cache "+name+" of this .NET runtime.");
  object placed;if(PlacedCaches.TryGetValue(name,out placed)&&field.GetValue(null)==placed)return;
  var arguments=field.FieldType.GetGenericArguments();var keys=Activator.CreateInstance(typeof(LookupKeys<>).MakeGenericType(arguments[0]),build);
  // With a capacity: an empty dictionary without one answers a lookup before it asks for the key's hash code.
  var cache=Activator.CreateInstance(field.FieldType,64,keys);keys.GetType().GetField("Cache").SetValue(keys,cache);PlacedCaches[name]=cache;field.SetValue(null,cache);
 }
 // A dictionary asks for the key's hash code before it reads its entries, so a lookup of a missing key can add it here. The
 // runtime locks these caches for every use and stores a key only after it looked the key up, which is when it is added.
 sealed class LookupKeys<K>:IEqualityComparer<K>{
  public IDictionary Cache;readonly Action<IDictionary,object> build;readonly HashSet<K> adding=new HashSet<K>();
  public LookupKeys(Action<IDictionary,object> build){this.build=build;}
  public bool Equals(K left,K right){return EqualityComparer<K>.Default.Equals(left,right);}
  public int GetHashCode(K key){if(adding.Add(key))try{if(!Cache.Contains(key))build(Cache,key);}finally{adding.Remove(key);}return key.GetHashCode();}
 }
#else
  PlaceCache("s_NameCachedCultures");PlaceCache("s_LcidCachedCultures");
 }
 static void PlaceCache(string name){var field=typeof(CultureInfo).GetField(name,BindingFlags.NonPublic|BindingFlags.Static);if(field==null)throw new InvalidOperationException("The CLR host cannot find the culture cache "+name+" of this .NET runtime.");if(!(field.GetValue(null) is CultureCache))field.SetValue(null,new CultureCache());}
 // The runtime stores a culture it built under the name the local data gives it, which never replaces the sandbox's.
 sealed class CultureCache:Hashtable{
  public override object this[object key]{
   get{var culture=base[key];if(culture!=null)return culture;culture=SandboxCultureOf(key);if(culture!=null)this[key]=culture;return culture;}
   set{lock(SyncRoot)if(base[key]==null)base[key]=value;}
  }
 }
#endif
 static string[] Patterns(string joined){return joined.Split((char)0x1F);}
 // Sets every writable public format property the table records, by its type.
 static void SetFormat(object format,Dictionary<string,string> data,string prefix){
  foreach(var property in format.GetType().GetProperties()){
   string text;if(!property.CanWrite||property.GetIndexParameters().Length>0||!data.TryGetValue(prefix+property.Name,out text))continue;var type=property.PropertyType;object value;
   if(type==typeof(string))value=text;else if(type==typeof(int))value=Int32.Parse(text,CultureInfo.InvariantCulture);else if(type==typeof(string[]))value=Patterns(text);else if(type==typeof(int[]))value=Patterns(text).Select(n=>Int32.Parse(n,CultureInfo.InvariantCulture)).ToArray();else if(type.IsEnum)value=Enum.Parse(type,text);else throw new InvalidOperationException("Unexpected culture property "+property.Name);
   // The sandbox's native digits of some cultures (zh-Hans-HK: 〇一二…) are not Unicode decimal digits, which the
   // setter refuses; formatting never uses them.
   if(property.Name=="NativeDigits")Field(typeof(NumberFormatInfo),NativeDigitsField).SetValue(format,value);else property.SetValue(format,value,null);
  }
 }
#if PAQVILO_CORECLR
 const string NativeDigitsField="_nativeDigits";
 // A new CultureInfo builds its date formats from the culture data modern .NET caches per name: its times, designators,
 // week rules and the default calendar's patterns and names are replaced by the sandbox's. (The .NET Framework reads
 // them from Windows again for every new CultureInfo, which takes the user's overrides: there it keeps Windows' data.)
 static void PatchCultureData(CultureInfo culture,Dictionary<string,string> data){
  const BindingFlags I=BindingFlags.NonPublic|BindingFlags.Instance;
  // Every value is read once first, so the runtime has loaded what it would otherwise load over the sandbox's.
  var format=culture.DateTimeFormat;foreach(var c in "dDtTy")format.GetAllDateTimePatterns(c);var touched=format.AMDesignator+format.PMDesignator+format.TimeSeparator+format.DateSeparator+format.MonthDayPattern+format.FirstDayOfWeek+format.CalendarWeekRule+format.DayNames.Length+format.AbbreviatedDayNames.Length+format.ShortestDayNames.Length+format.MonthNames.Length+format.AbbreviatedMonthNames.Length+format.MonthGenitiveNames.Length+format.AbbreviatedMonthGenitiveNames.Length;
  var cultureData=Field(typeof(CultureInfo),"_cultureData").GetValue(culture);
  Action<object,string,object> set=(target,name,value)=>Field(target.GetType(),name).SetValue(target,value);
  set(cultureData,"_sAM1159",data["df.AMDesignator"]);set(cultureData,"_sPM2359",data["df.PMDesignator"]);set(cultureData,"_sTimeSeparator",data["df.TimeSeparator"]);
  set(cultureData,"_saLongTimes",Patterns(data["all.T"]));set(cultureData,"_saShortTimes",Patterns(data["all.t"]));
  set(cultureData,"_iFirstDayOfWeek",(int)(DayOfWeek)Enum.Parse(typeof(DayOfWeek),data["df.FirstDayOfWeek"]));set(cultureData,"_iFirstWeekOfYear",(int)(CalendarWeekRule)Enum.Parse(typeof(CalendarWeekRule),data["df.CalendarWeekRule"]));
  var calendars=(Array)Field(cultureData.GetType(),"_calendars").GetValue(cultureData);var id=Convert.ToInt32(typeof(Calendar).GetProperty("ID",I).GetValue(culture.Calendar,null));var calendar=calendars.GetValue(id-1);
  if(calendar==null)throw new InvalidOperationException("the default calendar's data is not loaded");
  set(calendar,"saShortDates",Patterns(data["all.d"]));set(calendar,"saLongDates",Patterns(data["all.D"]));set(calendar,"saYearMonths",Patterns(data["all.y"]));set(calendar,"sMonthDay",data["df.MonthDayPattern"]);
  set(calendar,"saDayNames",Patterns(data["df.DayNames"]));set(calendar,"saAbbrevDayNames",Patterns(data["df.AbbreviatedDayNames"]));set(calendar,"saSuperShortDayNames",Patterns(data["df.ShortestDayNames"]));
  set(calendar,"saMonthNames",Patterns(data["df.MonthNames"]));set(calendar,"saAbbrevMonthNames",Patterns(data["df.AbbreviatedMonthNames"]));set(calendar,"saMonthGenitiveNames",Patterns(data["df.MonthGenitiveNames"]));set(calendar,"saAbbrevMonthGenitiveNames",Patterns(data["df.AbbreviatedMonthGenitiveNames"]));
  GC.KeepAlive(touched);
 }
#else
 const string NativeDigitsField="nativeDigits";
#endif
 static FieldInfo Field(Type type,string name){var field=type.GetField(name,BindingFlags.NonPublic|BindingFlags.Public|BindingFlags.Instance);if(field==null)throw new InvalidOperationException("this .NET runtime has no "+type.Name+"."+name);return field;}
#if PAQVILO_CORECLR
 // Windows ignores TZ. Pin only this process's caches, again before each invocation after a possible ClearCachedData.
 // Local must be stable across concurrent calls and distinct from Utc: reference identity decides DateTime.Kind.
 static readonly TimeZoneInfo WindowsLocalUtc=OperatingSystem.IsWindows()
  ?TimeZoneInfo.CreateCustomTimeZone("UTC",TimeSpan.Zero,TimeZoneInfo.Utc.DisplayName,TimeZoneInfo.Utc.StandardName):null;
 static void PinWindowsUtc(){
  var data=typeof(TimeZoneInfo).GetField("s_cachedData",BindingFlags.NonPublic|BindingFlags.Static)?.GetValue(null);
  if(data==null)throw new InvalidOperationException("The CLR host cannot find the Windows time zone cache.");
  lock(data){
   var type=data.GetType();
   Field(type,"_localTimeZone").SetValue(data,WindowsLocalUtc);
   // DateTime.Now on .NET 10 reads its own yearly offset from Windows. On .NET 11 it caches the next
   // transition of Local, so discarding that cache makes the next read use the pinned zone.
   var year=type.GetField("_oneYearLocalFromUtc",BindingFlags.NonPublic|BindingFlags.Instance);
   if(year!=null)year.SetValue(data,Activator.CreateInstance(year.FieldType,new object[]{DateTime.UtcNow.Year,TimeSpan.Zero,null}));
   else Field(type,"_dateTimeNowCache").SetValue(data,null);
  }
 }
 static void PinUtc(){
  if(Environment.GetEnvironmentVariable("TZ")!="UTC")Environment.SetEnvironmentVariable("TZ","UTC");
  if(OperatingSystem.IsWindows())PinWindowsUtc();
  else if(TimeZoneInfo.Local.Id!="UTC")TimeZoneInfo.ClearCachedData();
  var zone=typeof(TimeZone).GetField("currentTimeZone",BindingFlags.NonPublic|BindingFlags.Static);
  if(zone!=null)zone.SetValue(null,new UtcZone());
  if(TimeZoneInfo.Local.Id!="UTC"||TimeZoneInfo.Local.GetUtcOffset(DateTime.UtcNow)!=TimeSpan.Zero||
     (DateTime.Now-DateTime.UtcNow).Duration()>TimeSpan.FromMinutes(1)||DateTimeOffset.Now.Offset!=TimeSpan.Zero||
     TimeZone.CurrentTimeZone.GetUtcOffset(DateTime.Now)!=TimeSpan.Zero)throw new InvalidOperationException("The CLR host time zone is not UTC.");
 }
#else
 // .NET Framework has no public setter for the local zone: TimeZoneInfo.Local, the DateTime.Now offset cache and
 // TimeZone.CurrentTimeZone are replaced by UTC, again before each invocation (a plug-in may call ClearCachedData).
 static void PinUtc(){const BindingFlags S=BindingFlags.NonPublic|BindingFlags.Static,I=BindingFlags.NonPublic|BindingFlags.Instance;var cached=typeof(TimeZoneInfo).GetField("s_cachedData",S);var data=cached==null?null:cached.GetValue(null);var type=data==null?null:data.GetType();var local=type==null?null:type.GetField("m_localTimeZone",I);var year=type==null?null:type.GetField("m_oneYearLocalFromUtc",I);var rule=typeof(TimeZoneInfo).GetNestedType("OffsetAndRule",BindingFlags.NonPublic);var zone=typeof(TimeZone).GetField("currentTimeZone",S);if(local==null||year==null||rule==null||zone==null)throw new InvalidOperationException("The CLR host cannot pin the sandbox time zone to UTC on this .NET Framework.");lock(data){local.SetValue(data,TimeZoneInfo.Utc);year.SetValue(data,Activator.CreateInstance(rule,I|BindingFlags.Public,null,new object[]{DateTime.UtcNow.Year,TimeSpan.Zero,null},null));}zone.SetValue(null,new UtcZone());if(TimeZoneInfo.Local.Id!="UTC"||TimeZoneInfo.Local.GetUtcOffset(DateTime.UtcNow)!=TimeSpan.Zero||(DateTime.Now-DateTime.UtcNow).Duration()>TimeSpan.FromMinutes(1)||TimeZone.CurrentTimeZone.GetUtcOffset(DateTime.Now)!=TimeSpan.Zero)throw new InvalidOperationException("The CLR host time zone is not UTC.");}
#endif
 sealed class UtcZone:TimeZone {public override string StandardName{get{return TimeZoneInfo.Utc.StandardName;}}public override string DaylightName{get{return TimeZoneInfo.Utc.DaylightName;}}public override DaylightTime GetDaylightChanges(int year){return new DaylightTime(DateTime.MinValue,DateTime.MinValue,TimeSpan.Zero);}public override TimeSpan GetUtcOffset(DateTime time){return TimeSpan.Zero;}}
 // The listener and proxy are process-wide. Each invocation supplies its own rules to the executing thread
 // and the async work that inherits its ExecutionContext, including nested calls into a pooled host.
 static readonly AsyncLocal<OutboundPolicy> Outbound=new AsyncLocal<OutboundPolicy>();
 sealed class OutboundPolicy {
  public readonly string InvocationId;
  readonly KeyValuePair<string,string>[] Rules;
  public OutboundPolicy(string id,object rules){
   InvocationId=id;
   Rules=Array(rules).Select(Map).Select(rule=>new KeyValuePair<string,string>(Str(rule,"from"),Str(rule,"to"))).ToArray();
  }
  public Uri Rewrite(Uri request){
   foreach(var rule in Rules)if(request.AbsoluteUri.StartsWith(rule.Key,StringComparison.Ordinal))
    return new Uri(rule.Value+request.AbsoluteUri.Substring(rule.Key.Length),UriKind.Absolute);
   return request;
  }
 }
 static Uri LocalDestination(Uri request,bool rewrite){
  var policy=Outbound.Value;
  var destination=rewrite&&policy!=null?policy.Rewrite(request):request;
  // No name resolution and no system HTTP proxy. Check the final URI, even for a configured rewrite.
  if((destination.Scheme=="http"||destination.Scheme=="https")&&
    (destination.Host=="localhost"||destination.Host=="[::1]"||
     (destination.HostNameType==UriHostNameType.IPv4&&destination.Host.StartsWith("127.",StringComparison.Ordinal))))return destination;
  string message="CLR plug-in HTTP permits loopback only. Refused "+request.Scheme+"://"+request.Authority+request.AbsolutePath;
  // Framework may follow a redirect without its ExecutionContext. The pool routes an untagged diagnostic
  // only if one invocation is in flight. A missing context never enables rewrites.
  Send(new {kind="outbound-denied",invocationId=policy==null?null:policy.InvocationId,message=message});
  throw new InvalidOperationException(message);
 }
 sealed class LoopbackProxy:System.Net.IWebProxy {
#if !PAQVILO_CORECLR
  readonly object RewriteGate=new object();
#endif
  public System.Net.ICredentials Credentials{get;set;}
  public Uri GetProxy(Uri request){IsBypassed(request);return request;}
  public bool IsBypassed(Uri request){
#if PAQVILO_CORECLR
   // Also refuse external requests if HTTP diagnostics are disabled.
   LocalDestination(request,false);
#else
   // Framework HttpClient creates HttpWebRequest directly, bypassing WebRequest.RegisterPrefix. Both use
   // ServicePointManager's proxy decision before DNS. Its hook exposes only the existing destination Uri.
   lock(RewriteGate){
    var local=LocalDestination(request,true);
    if(!Object.ReferenceEquals(local,request)){
     var replace=typeof(Uri).GetMethod("CreateThisFromUri",BindingFlags.Instance|BindingFlags.NonPublic);
     if(replace==null)throw new InvalidOperationException("This .NET Framework cannot rewrite plug-in HTTP requests.");
     replace.Invoke(request,new object[]{local});
     LocalDestination(request,false);
     if(request.AbsoluteUri!=local.AbsoluteUri)throw new InvalidOperationException("The CLR HTTP rewrite failed.");
    }
   }
#endif
   return true;
  }
 }
#if PAQVILO_CORECLR
 // SocketsHttpHandler emits Start before selecting a connection, also for automatic redirects and HttpWebRequest.
 sealed class HttpObserver:IObserver<DiagnosticListener>,IObserver<KeyValuePair<string,object>> {
  public void OnNext(DiagnosticListener listener){
   if(listener.Name=="HttpHandlerDiagnosticListener")listener.Subscribe(this);
  }
  public void OnNext(KeyValuePair<string,object> entry){
   if(entry.Key!="System.Net.Http.HttpRequestOut.Start")return;
   var request=(System.Net.Http.HttpRequestMessage)entry.Value.GetType().GetProperty("Request").GetValue(entry.Value);
   request.RequestUri=LocalDestination(request.RequestUri,true);
  }
  public void OnCompleted(){}
  public void OnError(Exception error){}
 }
#else
 // The default proxy is not asked when a plug-in sets its own proxy or none. Whatever its proxy, HttpWebRequest (also below
 // HttpClient and WebClient) takes a connection group from its ServicePoint before it resolves a name or connects, so the
 // check is there. The address of a ServicePoint is the host of the connection: the destination, or the custom proxy.
 // Looking up a ServicePoint to change its settings sends nothing and stays allowed. .NET Framework has no public event
 // for this; the System.Diagnostics.DiagnosticSource package observes requests through the same two fields.
 static FieldInfo ConnectionGroupTable;
 static FieldInfo TableField(Type type,string name,BindingFlags scope){
  var field=type.GetField(name,BindingFlags.NonPublic|scope);
  if(field==null||field.FieldType!=typeof(Hashtable))throw new InvalidOperationException("The CLR host cannot limit plug-in HTTP to loopback: this .NET Framework has no "+type.Name+"."+name+".");
  return field;
 }
 // Passes every call on to the table it replaces, which can already be the replacement of a diagnostics package.
 class TableView:Hashtable,IEnumerable {
  readonly Hashtable Inner;
  protected TableView(Hashtable inner){Inner=inner;}
  public override int Count{get{return Inner.Count;}}
  public override bool IsReadOnly{get{return Inner.IsReadOnly;}}
  public override bool IsFixedSize{get{return Inner.IsFixedSize;}}
  public override bool IsSynchronized{get{return Inner.IsSynchronized;}}
  public override object SyncRoot{get{return Inner.SyncRoot;}}
  public override ICollection Keys{get{return Inner.Keys;}}
  public override ICollection Values{get{return Inner.Values;}}
  public override object this[object key]{get{return Inner[key];}set{Inner[key]=value;}}
  public override void Add(object key,object value){Inner.Add(key,value);}
  public override void Clear(){Inner.Clear();}
  public override object Clone(){return Inner.Clone();}
  public override bool Contains(object key){return Inner.Contains(key);}
  public override bool ContainsKey(object key){return Inner.ContainsKey(key);}
  public override bool ContainsValue(object value){return Inner.ContainsValue(value);}
  public override void CopyTo(System.Array array,int index){Inner.CopyTo(array,index);}
  public override IDictionaryEnumerator GetEnumerator(){return Inner.GetEnumerator();}
  IEnumerator IEnumerable.GetEnumerator(){return Inner.GetEnumerator();}
  public override void Remove(object key){Inner.Remove(key);}
 }
 // ServicePointManager stores each new ServicePoint here, before any request can use it.
 sealed class ServicePoints:TableView {
  public ServicePoints(Hashtable inner):base(inner){}
  public override object this[object key]{
   get{return base[key];}
   set{
    var reference=value as WeakReference;
    var point=reference==null?null:reference.Target as System.Net.ServicePoint;
    // A "ByHost:" entry (SmtpClient) has no address and never serves HttpWebRequest.
    if(point!=null&&!((string)key).StartsWith("ByHost:",StringComparison.Ordinal))
     ConnectionGroupTable.SetValue(point,new ConnectionGroups(point.Address,(Hashtable)ConnectionGroupTable.GetValue(point)));
    base[key]=value;
   }
  }
 }
 // A refused request adds no group, so the next request to the same host is checked again.
 sealed class ConnectionGroups:TableView {
  // A copy: the address is the Uri of the first request, which a rewrite of the proxy hook can change afterwards. Its path
  // belongs to that request only, so it is left out.
  readonly Uri Host;
  public ConnectionGroups(Uri address,Hashtable inner):base(inner){Host=new Uri(address.GetLeftPart(UriPartial.Authority));}
  public override object this[object key]{
   get{return base[key];}
   set{
    // .NET Framework does not ask a proxy for an address with IsLoopback, so the same addresses pass here.
    if(!Host.IsLoopback)LocalDestination(Host,false);
    base[key]=value;
   }
  }
 }
#endif
 static void InstallOutboundPolicy(){
  var proxy=new LoopbackProxy();
#if PAQVILO_CORECLR
  // An inherited opt-out of HTTP activity propagation must not disable the request-start policy.
  AppContext.SetSwitch("System.Net.Http.EnableActivityPropagation",true);
  System.Net.Http.HttpClient.DefaultProxy=proxy;
  DiagnosticListener.AllListeners.Subscribe(new HttpObserver());
#else
  ConnectionGroupTable=TableField(typeof(System.Net.ServicePoint),"m_ConnectionGroupList",BindingFlags.Instance);
  var points=TableField(typeof(System.Net.ServicePointManager),"s_ServicePointTable",BindingFlags.Static);
  points.SetValue(null,new ServicePoints((Hashtable)points.GetValue(null)));
#endif
  System.Net.WebRequest.DefaultWebProxy=proxy;
 }
 // .NET Framework can wrap the exception of a handler, and a static initializer that needs the dependency hides it.
 sealed class DependencyPathTooLong:PathTooLongException{public DependencyPathTooLong(string message):base(message){}}
 // Modern .NET words an assembly that it does not find in another way than .NET Framework, whose text the sandbox answers,
 // also to a plug-in that catches the exception (recorded 2026-12-23 and 2026-12-24, two runs). So the message is set
 // while the exception is thrown, before any catch reads it.
#if PAQVILO_CORECLR
 static readonly FieldInfo ExceptionMessage=typeof(Exception).GetField("_message",BindingFlags.NonPublic|BindingFlags.Instance);
 static void WordNotFound(object sender,System.Runtime.ExceptionServices.FirstChanceExceptionEventArgs raised){
  var missing=raised.Exception as FileNotFoundException;if(missing==null||ExceptionMessage==null)return;
  var text=System.Text.RegularExpressions.Regex.Replace(missing.Message,@"^(Could not load file or assembly '[^']*')\. (The system cannot find the file specified\.)\s*$","$1 or one of its dependencies. $2");
  if(text!=missing.Message)ExceptionMessage.SetValue(missing,text);
 }
#endif
 static int ExecuteLine(Dictionary<string,object> input){
  InvocationLease lease=null;bool pluginExecuting=false;var invocationId=Get(input,"invocationId") as string;try{
   PinUtc();InstallSandboxCultures();var context=Map(Get(input,"context")).ToDictionary(p=>p.Key,p=>Decode(p.Value));context["InputParameters"]=Decode(Get(input,"inputParameters"));context["OutputParameters"]=Decode(Get(input,"outputParameters"));context["SharedVariables"]=Decode(Get(input,"sharedVariables"));context["PreEntityImages"]=Images(Get(input,"preImages"));context["PostEntityImages"]=Images(Get(input,"postImages"));
   Outbound.Value=new OutboundPolicy(invocationId,Get(input,"outboundRewrites"));
   ExactVersions=Array(Get(input,"exactAssemblies")).Cast<string>().ToArray();AnyVersions=Array(Get(input,"anyVersionAssemblies")).Cast<string>().ToArray();
   lease=new InvocationLease(context,invocationId);var assembly=LoadPlugin(Str(input,"assembly"));lease.Plugin=assembly;var expected=Str(input,"expectedAssemblyName");if(expected.Length>0&&assembly.GetName().Name!=expected)throw Unsupported("CLR assembly identity differs from the exported registration.");var type=assembly.GetType(Str(input,"typeName"),true);
   // Debug is a trusted local descriptor opt-in. Gate before construction so constructor and Execute breakpoints bind.
   if(Object.Equals(Get(input,"debug"),true)&&!Debugger.IsAttached){Send(new {kind="debug-wait",invocationId=invocationId,pid=Process.GetCurrentProcess().Id});while(!Debugger.IsAttached)Thread.Sleep(50);}
#if PAQVILO_WORKFLOW
   pluginExecuting=true;
   RunActivity(type,context,lease);
#else
   if(!typeof(IPlugin).IsAssignableFrom(type))throw Unsupported("The configured original type does not implement IPlugin.");
   object plugin;var ctor=type.GetConstructor(new[]{typeof(string),typeof(string)});if(ctor!=null)plugin=ctor.Invoke(new object[]{Get(input,"unsecureConfiguration"),Get(input,"secureConfiguration")});else{ctor=type.GetConstructor(new[]{typeof(string)});plugin=ctor!=null?ctor.Invoke(new object[]{Get(input,"unsecureConfiguration")}):Activator.CreateInstance(type);}
   pluginExecuting=true;((IPlugin)plugin).Execute(new Services(context,lease));
#endif
   pluginExecuting=false;var parameters=(ParameterCollection)context["InputParameters"];Send(new {kind="result",invocationId=invocationId,target=parameters.Contains("Target")?Wire(parameters["Target"]):null,inputParameters=Wire(parameters),outputParameters=Wire(context["OutputParameters"]),sharedVariables=Wire(context["SharedVariables"]),assemblyFullName=type.Assembly.FullName,sdkFullName=typeof(IPlugin).Assembly.FullName});return 0;
  }catch(Exception cause){while(cause is TargetInvocationException&&cause.InnerException!=null)cause=cause.InnerException;if(cause is FileLoadException||cause is TypeInitializationException)cause=cause.GetBaseException() as DependencyPathTooLong??cause;var plugin=cause as InvalidPluginExecutionException;var fault=cause as FaultException<OrganizationServiceFault>;var detail=fault==null?null:fault.Detail;int callbackCode=0;bool callback=lease!=null&&lease.TryError(cause,out callbackCode);Send(new {kind="failure",invocationId=invocationId,duringPluginExecute=pluginExecuting,pluginException=plugin!=null,code=cause is NotSupportedException&&(!pluginExecuting||IsAdapterUnsupported(cause))?"LocalPluginSdkUnsupported":"PluginValidation",message=cause.Message,exceptionType=cause.GetType().FullName,errorCode=plugin!=null?(object)plugin.ErrorCode:detail!=null?(object)detail.ErrorCode:callback?(object)callbackCode:null,operationStatus=plugin==null?null:plugin.Status.ToString(),httpStatus=plugin==null?null:HttpStatus(plugin),exceptionDetails=plugin!=null?(object)plugin.ExceptionDetails:detail!=null?(object)detail.ErrorDetails.ToDictionary(p=>p.Key,p=>Wire(p.Value)):null});return 1;}finally{if(lease!=null)lease.Close();}
 }
}
#if PAQVILO_IDENTITY
// The platform's internal managed-identity contract its ManagedIdentityServiceProvider implements (sandbox 'services' block);
// it declares nothing a plug-in can call.
namespace Microsoft.Xrm.Sdk {interface IInternalManagedIdentityService {}}
#endif

#if PAQVILO_CORECLR
// Modern .NET has no System.Web.Extensions. The protocol's JSON goes through System.Text.Json with JavaScriptSerializer's
// object model: an object is a Dictionary<string,object>, an array an object[], a whole number an int, else a long, else a
// decimal, and any other number a decimal when it has no exponent, else a double.
sealed class JavaScriptSerializer {
 public int MaxJsonLength{get;set;}
 public int RecursionLimit{get;set;}=100;
 public string Serialize(object value){return JsonSerializer.Serialize<object>(value,new JsonSerializerOptions{MaxDepth=RecursionLimit});}
 public object DeserializeObject(string input){using(var document=JsonDocument.Parse(input,new JsonDocumentOptions{MaxDepth=RecursionLimit}))return Read(document.RootElement);}
 static object Read(JsonElement element){
  switch(element.ValueKind){
   case JsonValueKind.Object:{var map=new Dictionary<string,object>();foreach(var property in element.EnumerateObject())map[property.Name]=Read(property.Value);return map;}
   case JsonValueKind.Array:return element.EnumerateArray().Select(Read).ToArray();
   case JsonValueKind.String:return element.GetString();
   case JsonValueKind.True:return true;
   case JsonValueKind.False:return false;
   case JsonValueKind.Number:{int whole;if(element.TryGetInt32(out whole))return whole;long wide;if(element.TryGetInt64(out wide))return wide;var raw=element.GetRawText();decimal exact;if(raw.IndexOfAny(new[]{'e','E'})<0&&Decimal.TryParse(raw,NumberStyles.Number,CultureInfo.InvariantCulture,out exact))return exact;return element.GetDouble();}
   default:return null;
  }
 }
}
#endif
