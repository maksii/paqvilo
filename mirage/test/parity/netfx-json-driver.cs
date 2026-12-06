// Case driver of the netfx-json parity surface. The same source runs the cases on the .NET Framework's own
// System.Web.Extensions (capture-netfx-json.mjs, Windows) and on Paqvilo's compatible System.Web.Extensions under modern
// .NET (adapters/netfx-json.mjs). One JSON input per line on stdin, one JSON output per line on stdout. The driver reads and
// writes its own JSON, so the serializer under test never parses a case or formats a result.
// C# 5: the .NET Framework compiler builds it.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;

namespace PaqviloJson {
  public class Sample {
    public string field;
    public string Name { get; set; }
    public int Count { get; set; }
    public DateTime When { get; set; }
    public Guid Id { get; set; }
    public decimal Amount { get; set; }
    public List<string> Tags { get; set; }
    public Dictionary<string, object> Bag { get; set; }
    public DayOfWeek Day { get; set; }
    public int? Maybe { get; set; }
    [ScriptIgnore] public string Secret { get; set; }
    public object Any { get; set; }
    public double Ratio { get; set; }
    public char Letter { get; set; }
    public bool Flag { get; set; }
    public Uri Link { get; set; }
    public long Big { get; set; }
    public string ReadOnly { get { return "ro"; } }
    public string WriteOnly { set { } }
    private string Hidden { get; set; }
    public static string Static { get; set; }
    public string this[int i] { get { return "indexer"; } }
    public Sample Child { get; set; }
    public int[] Numbers { get; set; }
    public static readonly string StaticField = "static";
    public readonly string ReadOnlyField = "rof";
    internal string InternalField = "internal";
  }
  public class Derived : Sample {
    public string Extra { get; set; }
    public new string Name { get; set; }
  }
  public struct Point { public int X; public int Y { get; set; } }
  public class NoDefaultCtor { public NoDefaultCtor(int x) { X = x; } public int X { get; set; } }
  public abstract class Shape { public string Kind { get; set; } }
  public class Circle : Shape { public double Radius { get; set; } }
  public class Square : Shape { public double Side { get; set; } }
  public interface IThing { }
  public class Thrower { public string Boom { get { throw new InvalidOperationException("boom"); } } }
  public class Node { public string Name { get; set; } public Node Next { get; set; } }
  [Flags] public enum Perm { None = 0, Read = 1, Write = 2, Exec = 4 }
  public enum Wide : long { A = 5000000000L, B = -1 }
  public class ConverterTarget { public string A { get; set; } public int B { get; set; } }
  public class ConverterDerived : ConverterTarget { public string Extra { get; set; } }
  public class Thing : IThing { public string A { get; set; } }
  public class WideProperty { public Wide E { get; set; } }
  public class WideField { public Wide E; }
  public class IgnoreBase {
    [ScriptIgnore] public virtual string Plain { get; set; }
    [ScriptIgnore(ApplyToOverrides = true)] public virtual string Applied { get; set; }
    public string Kept { get; set; }
  }
  public class IgnoreDerived : IgnoreBase {
    public override string Plain { get; set; }
    public override string Applied { get; set; }
  }
  public class IgnoreDeeper : IgnoreDerived {
    public override string Plain { get; set; }
    public override string Applied { get; set; }
  }
  public class IgnoreMiddle : IgnoreBase {
    [ScriptIgnore(ApplyToOverrides = true)] public override string Plain { get; set; }
    [ScriptIgnore] public override string Applied { get; set; }
  }
  public class IgnoreBelowMiddle : IgnoreMiddle {
    public override string Plain { get; set; }
    public override string Applied { get; set; }
  }
  public class Holder {
    public object Value { get; set; }
    public Shape Shape { get; set; }
    public List<Shape> Shapes { get; set; }
    public Dictionary<string, int> Counts { get; set; }
    public IList<string> Names { get; set; }
    public IEnumerable<int> Seq { get; set; }
    public Point P { get; set; }
    public Perm Perm { get; set; }
    public DateTime? MaybeDate { get; set; }
    public TimeSpan Span { get; set; }
    public byte[] Bytes { get; set; }
    public Hashtable Table { get; set; }
    public ArrayList List { get; set; }
    public ConverterTarget Converted { get; set; }
    public IDictionary<string, object> Map { get; set; }
    public string[] Strings { get; set; }
  }
  public class TargetConverter : JavaScriptConverter {
    public override IEnumerable<Type> SupportedTypes { get { return new[] { typeof(ConverterTarget) }; } }
    public override IDictionary<string, object> Serialize(object obj, JavaScriptSerializer serializer) {
      var target = (ConverterTarget)obj;
      var result = new Dictionary<string, object>();
      result["a"] = target.A;
      result["b"] = target.B * 2;
      return result;
    }
    public override object Deserialize(IDictionary<string, object> dictionary, Type type, JavaScriptSerializer serializer) {
      var target = new ConverterTarget();
      object value;
      if (dictionary.TryGetValue("a", out value)) target.A = (string)value;
      if (dictionary.TryGetValue("b", out value)) target.B = serializer.ConvertToType<int>(value) / 2;
      return target;
    }
  }

  public class InterfaceConverter : JavaScriptConverter {
    public override IEnumerable<Type> SupportedTypes { get { return new[] { typeof(IThing) }; } }
    public override IDictionary<string, object> Serialize(object obj, JavaScriptSerializer serializer) { return new Dictionary<string, object>(); }
    public override object Deserialize(IDictionary<string, object> dictionary, Type type, JavaScriptSerializer serializer) { return new Thing(); }
  }
  public class NullTypeConverter : InterfaceConverter {
    public override IEnumerable<Type> SupportedTypes { get { return new Type[] { null }; } }
  }

  public static class Driver {
    public static int Main() {
#if PAQVILO_NETFX
      PinUtc();
#else
      PinUtcModern();
#endif
      var culture = CultureInfo.GetCultureInfo("en-US");
      CultureInfo.DefaultThreadCurrentCulture = culture;
      CultureInfo.DefaultThreadCurrentUICulture = culture;
      System.Threading.Thread.CurrentThread.CurrentCulture = culture;
      System.Threading.Thread.CurrentThread.CurrentUICulture = culture;
      var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
      var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
      output.AutoFlush = true;
      string line;
      while ((line = input.ReadLine()) != null) {
        if (line.Length == 0) continue;
        string answer;
        try { answer = Run((Dictionary<string, object>)new Reader(line).ReadDocument()); }
        catch (Exception error) { answer = "{\"driverError\":" + Quote(error.ToString()) + "}"; }
        output.WriteLine(answer);
      }
      return 0;
    }

#if PAQVILO_NETFX
    // The Dataverse sandbox runs in UTC; the plug-in host pins the .NET Framework's local zone the same way.
    static void PinUtc() {
      const BindingFlags S = BindingFlags.NonPublic | BindingFlags.Static, I = BindingFlags.NonPublic | BindingFlags.Instance;
      var data = typeof(TimeZoneInfo).GetField("s_cachedData", S).GetValue(null);
      var type = data.GetType();
      var rule = typeof(TimeZoneInfo).GetNestedType("OffsetAndRule", BindingFlags.NonPublic);
      lock (data) {
        type.GetField("m_localTimeZone", I).SetValue(data, TimeZoneInfo.Utc);
        type.GetField("m_oneYearLocalFromUtc", I).SetValue(data, Activator.CreateInstance(rule, I | BindingFlags.Public, null, new object[] { DateTime.UtcNow.Year, TimeSpan.Zero, null }, null));
      }
      if (TimeZoneInfo.Local.Id != "UTC" || (DateTime.Now - DateTime.UtcNow).Duration() > TimeSpan.FromMinutes(1)) throw new InvalidOperationException("The driver time zone is not UTC.");
    }
#endif

#if !PAQVILO_NETFX
    // Modern .NET reads TZ=UTC on macOS and Linux; on Windows it reads the system zone, so the cached zone is replaced,
    // and so is the cached offset of DateTime.Now. Up to .NET 10 that is `_oneYearLocalFromUtc` (an OffsetAndRule;
    // left empty, it is read again from the system zone); from .NET 11 it is `_dateTimeNowCache` (a public field of
    // the internal CachedData), which, left empty, is computed again from the replaced zone.
    static void PinUtcModern() {
      if (TimeZoneInfo.Local.BaseUtcOffset != TimeSpan.Zero || TimeZoneInfo.Local.SupportsDaylightSavingTime) {
        const BindingFlags S = BindingFlags.NonPublic | BindingFlags.Static, I = BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.Instance;
        var data = typeof(TimeZoneInfo).GetField("s_cachedData", S).GetValue(null);
        var type = data.GetType();
        var rule = typeof(TimeZoneInfo).GetNestedType("OffsetAndRule", BindingFlags.NonPublic);
        lock (data) {
          type.GetField("_localTimeZone", I).SetValue(data, TimeZoneInfo.Utc);
          if (rule != null) type.GetField("_oneYearLocalFromUtc", I).SetValue(data, Activator.CreateInstance(rule, I, null, new object[] { DateTime.UtcNow.Year, TimeSpan.Zero, null }, null));
          var now = type.GetField("_dateTimeNowCache", I);
          if (now != null) now.SetValue(data, null);
        }
      }
      var offset = DateTime.Now - DateTime.UtcNow;
      if (TimeZoneInfo.Local.BaseUtcOffset != TimeSpan.Zero || offset.Duration() > TimeSpan.FromMinutes(1)) throw new InvalidOperationException("The driver time zone is not UTC (" + TimeZoneInfo.Local.Id + ", " + Environment.Version + ", DateTime.Now is UTC " + offset + ").");
    }
#endif

    static string Run(Dictionary<string, object> input) {
      var op = (string)input["op"];
      try {
        var serializer = Serializer(input);
        switch (op) {
          case "defaults": {
            var fresh = new JavaScriptSerializer();
            return "{\"value\":{\"maxJsonLength\":" + fresh.MaxJsonLength.ToString(CultureInfo.InvariantCulture) + ",\"recursionLimit\":" + fresh.RecursionLimit.ToString(CultureInfo.InvariantCulture) + "}}";
          }
          case "serialize":
            return "{\"json\":" + Quote(serializer.Serialize(Build(input["value"]))) + "}";
          case "serializeInto": {
            var builder = new StringBuilder("prefix:");
            serializer.Serialize(Build(input["value"]), builder);
            return "{\"json\":" + Quote(builder.ToString()) + "}";
          }
          case "deserializeObject":
            return "{\"value\":" + Dump(serializer.DeserializeObject((string)input["json"]), 0) + "}";
          case "deserialize":
            return "{\"value\":" + Dump(serializer.Deserialize((string)input["json"], TypeOf((string)input["type"])), 0) + "}";
          case "deserializeGeneric": {
            var method = typeof(JavaScriptSerializer).GetMethods().First(m => m.Name == "Deserialize" && m.IsGenericMethodDefinition).MakeGenericMethod(TypeOf((string)input["type"]));
            return "{\"value\":" + Dump(method.Invoke(serializer, new object[] { (string)input["json"] }), 0) + "}";
          }
          case "convertToType":
            return "{\"value\":" + Dump(serializer.ConvertToType(Build(input["value"]), TypeOf((string)input["type"])), 0) + "}";
          case "roundTrip": {
            var type = TypeOf((string)input["type"]);
            var first = serializer.Serialize(Build(input["value"]));
            var back = serializer.Deserialize(first, type);
            return "{\"json\":" + Quote(first) + ",\"value\":" + Dump(back, 0) + "}";
          }
          case "resolveTypeId":
            return "{\"value\":" + Quote(new SimpleTypeResolver().ResolveTypeId(input["type"] == null ? null : TypeOf((string)input["type"]))) + "}";
          default: throw new ArgumentException("unknown op " + op);
        }
      } catch (Exception error) {
        var root = error;
        while (root is TargetInvocationException && root.InnerException != null) root = root.InnerException;
        var inner = root.InnerException;
        return "{\"error\":{\"type\":" + Quote(root.GetType().FullName) + ",\"message\":" + Quote(root.Message) + (inner == null ? "" : ",\"inner\":" + Quote(inner.GetType().FullName)) + "}}";
      }
    }

    static JavaScriptSerializer Serializer(Dictionary<string, object> input) {
      object settings;
      if (!input.TryGetValue("settings", out settings) || settings == null) return new JavaScriptSerializer();
      var map = (Dictionary<string, object>)settings;
      object value;
      var serializer = map.TryGetValue("resolver", out value) && Equals(value, true) ? new JavaScriptSerializer(new SimpleTypeResolver()) : new JavaScriptSerializer();
      if (map.TryGetValue("maxJsonLength", out value)) serializer.MaxJsonLength = Int32.Parse((string)value, CultureInfo.InvariantCulture);
      if (map.TryGetValue("recursionLimit", out value)) serializer.RecursionLimit = Int32.Parse((string)value, CultureInfo.InvariantCulture);
      if (map.TryGetValue("converter", out value) && Equals(value, true)) serializer.RegisterConverters(new JavaScriptConverter[] { new TargetConverter() });
      if (Equals(value, "interface")) serializer.RegisterConverters(new JavaScriptConverter[] { new InterfaceConverter() });
      if (Equals(value, "null type")) serializer.RegisterConverters(new JavaScriptConverter[] { new NullTypeConverter() });
      return serializer;
    }

    static readonly Dictionary<string, Type> Types = new Dictionary<string, Type> {
      { "Sample", typeof(Sample) }, { "Derived", typeof(Derived) }, { "Point", typeof(Point) }, { "NoDefaultCtor", typeof(NoDefaultCtor) },
      { "Shape", typeof(Shape) }, { "Circle", typeof(Circle) }, { "IThing", typeof(IThing) }, { "Holder", typeof(Holder) },
      { "ConverterTarget", typeof(ConverterTarget) }, { "IgnoreBase", typeof(IgnoreBase) }, { "IgnoreDerived", typeof(IgnoreDerived) }, { "IgnoreDeeper", typeof(IgnoreDeeper) }, { "IgnoreMiddle", typeof(IgnoreMiddle) }, { "IgnoreBelowMiddle", typeof(IgnoreBelowMiddle) }, { "Node", typeof(Node) }, { "Perm", typeof(Perm) }, { "Wide", typeof(Wide) },
      { "Int32", typeof(int) }, { "Int64", typeof(long) }, { "Int16", typeof(short) }, { "Byte", typeof(byte) }, { "SByte", typeof(sbyte) },
      { "UInt32", typeof(uint) }, { "UInt64", typeof(ulong) }, { "Double", typeof(double) }, { "Single", typeof(float) },
      { "Decimal", typeof(decimal) }, { "String", typeof(string) }, { "Boolean", typeof(bool) }, { "Char", typeof(char) },
      { "DateTime", typeof(DateTime) }, { "DateTimeOffset", typeof(DateTimeOffset) }, { "TimeSpan", typeof(TimeSpan) },
      { "Guid", typeof(Guid) }, { "Uri", typeof(Uri) }, { "DayOfWeek", typeof(DayOfWeek) }, { "Object", typeof(object) },
      { "Nullable<Int32>", typeof(int?) }, { "Nullable<DateTime>", typeof(DateTime?) }, { "Nullable<DayOfWeek>", typeof(DayOfWeek?) },
      { "List<Int32>", typeof(List<int>) }, { "List<String>", typeof(List<string>) }, { "List<Object>", typeof(List<object>) },
      { "List<Sample>", typeof(List<Sample>) }, { "List<Shape>", typeof(List<Shape>) }, { "Int32[]", typeof(int[]) },
      { "String[]", typeof(string[]) }, { "Object[]", typeof(object[]) }, { "Byte[]", typeof(byte[]) }, { "Int32[][]", typeof(int[][]) },
      { "Dictionary<String,Int32>", typeof(Dictionary<string, int>) }, { "Dictionary<String,Object>", typeof(Dictionary<string, object>) },
      { "Dictionary<String,Sample>", typeof(Dictionary<string, Sample>) }, { "Dictionary<Int32,String>", typeof(Dictionary<int, string>) },
      { "Dictionary<Object,Object>", typeof(Dictionary<object, object>) }, { "IDictionary<String,Object>", typeof(IDictionary<string, object>) },
      { "IList<String>", typeof(IList<string>) }, { "IEnumerable<Int32>", typeof(IEnumerable<int>) }, { "ICollection<Int32>", typeof(ICollection<int>) },
      { "ArrayList", typeof(ArrayList) }, { "Hashtable", typeof(Hashtable) }, { "IDictionary", typeof(IDictionary) }, { "IList", typeof(IList) },
      { "IEnumerable", typeof(IEnumerable) }, { "ICollection", typeof(ICollection) }, { "KeyValuePair<String,Int32>", typeof(KeyValuePair<string, int>) },
      { "HashSet<Int32>", typeof(HashSet<int>) }, { "Queue<Int32>", typeof(Queue<int>) }, { "SortedList<String,Int32>", typeof(SortedList<string, int>) },
      { "ReadOnlyCollection<Int32>", typeof(System.Collections.ObjectModel.ReadOnlyCollection<int>) },
      { "ConverterDerived", typeof(ConverterDerived) }, { "Thing", typeof(Thing) }, { "WideProperty", typeof(WideProperty) }, { "WideField", typeof(WideField) },
      { "Version", typeof(Version) }, { "UriBuilder", typeof(UriBuilder) }, { "InvalidOperationException", typeof(InvalidOperationException) },
      { "NameValueCollection", typeof(System.Collections.Specialized.NameValueCollection) }, { "XmlDocument", typeof(System.Xml.XmlDocument) },
      { "ExpandoObject", typeof(System.Dynamic.ExpandoObject) }, { "MailAddress", typeof(System.Net.Mail.MailAddress) },
      { "BigInteger", typeof(System.Numerics.BigInteger) }, { "ObservableCollection<Int32>", typeof(System.Collections.ObjectModel.ObservableCollection<int>) },
      { "ConcurrentDictionary<String,Int32>", typeof(System.Collections.Concurrent.ConcurrentDictionary<string, int>) },
      { "ConcurrentBag<Int32>", typeof(System.Collections.Concurrent.ConcurrentBag<int>) }, { "Stack<Int32>", typeof(Stack<int>) },
    };
    static Type TypeOf(string name) {
      Type type;
      if (!Types.TryGetValue(name, out type)) throw new ArgumentException("unknown driver type " + name);
      return type;
    }

    // ---- values the cases describe -------------------------------------------------------------------------------
    static string S(object value) { return (string)value; }
    static object Build(object node) {
      if (node == null) return null;
      var list = node as List<object>;
      if (list == null) throw new ArgumentException("a value node is an array");
      var kind = (string)list[0];
      var inv = CultureInfo.InvariantCulture;
      switch (kind) {
        case "str": return S(list[1]);
        case "chars": {
          int from = Int32.Parse(S(list[1]), inv), to = Int32.Parse(S(list[2]), inv);
          var builder = new StringBuilder();
          for (var c = from; c <= to; c++) builder.Append((char)c);
          return builder.ToString();
        }
        case "int": return Int32.Parse(S(list[1]), inv);
        case "long": return Int64.Parse(S(list[1]), inv);
        case "ulong": return UInt64.Parse(S(list[1]), inv);
        case "uint": return UInt32.Parse(S(list[1]), inv);
        case "short": return Int16.Parse(S(list[1]), inv);
        case "ushort": return UInt16.Parse(S(list[1]), inv);
        case "byte": return Byte.Parse(S(list[1]), inv);
        case "sbyte": return SByte.Parse(S(list[1]), inv);
        case "dbl": return Dbl(S(list[1]));
        case "flt": return (float)Dbl(S(list[1]));
        case "dblbits": return BitConverter.Int64BitsToDouble(Int64.Parse(S(list[1]), NumberStyles.HexNumber, inv));
        case "fltbits": return BitConverter.ToSingle(BitConverter.GetBytes(Int32.Parse(S(list[1]), inv)), 0);
        case "dec": return Decimal.Parse(S(list[1]), NumberStyles.Float, inv);
        case "bool": return (bool)list[1];
        case "char": return (char)Int32.Parse(S(list[1]), inv);
        case "date": return new DateTime(Int64.Parse(S(list[1]), inv), (DateTimeKind)Enum.Parse(typeof(DateTimeKind), S(list[2])));
        case "dto": return new DateTimeOffset(Int64.Parse(S(list[1]), inv), TimeSpan.FromMinutes(Int32.Parse(S(list[2]), inv)));
        case "span": return new TimeSpan(Int64.Parse(S(list[1]), inv));
        case "guid": return new Guid(S(list[1]));
        case "uri": return new Uri(S(list[1]), S(list[2]) == "abs" ? UriKind.Absolute : UriKind.Relative);
        case "enum": return Enum.ToObject(TypeOf(S(list[1])), Int64.Parse(S(list[2]), inv));
        case "dbnull": return DBNull.Value;
        case "bytes": return ((List<object>)list[1]).Select(x => Byte.Parse(S(x), inv)).ToArray();
        case "array": return TypedArray(S(list[1]), (List<object>)list[2]);
        case "list": {
          var items = (List<object>)list[2];
          switch (S(list[1])) {
            case "Int32": return items.Select(x => (int)Build(x)).ToList();
            case "String": return items.Select(x => (string)Build(x)).ToList();
            default: return items.Select(Build).ToList();
          }
        }
        case "arraylist": return new ArrayList(((List<object>)list[1]).Select(Build).ToArray());
        case "iter": return Iterate(((List<object>)list[1]).Select(Build).ToArray());
        case "hashset": return new HashSet<int>(((List<object>)list[1]).Select(x => (int)Build(x)));
        case "dict": { var d = new Dictionary<string, object>(); foreach (List<object> p in (List<object>)list[1]) d[S(p[0])] = Build(p[1]); return d; }
        case "sdict": { var d = new SortedDictionary<string, object>(StringComparer.Ordinal); foreach (List<object> p in (List<object>)list[1]) d[S(p[0])] = Build(p[1]); return d; }
        case "dictint": { var d = new Dictionary<int, object>(); foreach (List<object> p in (List<object>)list[1]) d[Int32.Parse(S(p[0]), inv)] = Build(p[1]); return d; }
        case "dictobj": { var d = new Dictionary<object, object>(); foreach (List<object> p in (List<object>)list[1]) d[Build(p[0])] = Build(p[1]); return d; }
        case "dictsi": { var d = new Dictionary<string, int>(); foreach (List<object> p in (List<object>)list[1]) d[S(p[0])] = (int)Build(p[1]); return d; }
        case "hashtable": { var d = new Hashtable(); foreach (List<object> p in (List<object>)list[1]) d[S(p[0])] = Build(p[1]); return d; }
        case "kvp": return new KeyValuePair<string, object>(S(list[1]), Build(list[2]));
        case "tuple": return Tuple.Create(Build(list[1]), Build(list[2]));
        case "anon": return new { A = 1, b = "x", C = (object)null, D = new[] { 1, 2 } };
        case "obj": {
          var type = TypeOf(S(list[1]));
          // No lookup by name: the .NET Framework orders members by its reflection cache, which a lookup by name fills out
          // of declaration order. Full lists keep it in declaration order, as in a plug-in that sets members in code.
          var target = Activator.CreateInstance(type);
          var all = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;
          var properties = type.GetProperties(all);
          var fields = type.GetFields(all);
          foreach (List<object> p in (List<object>)list[2]) {
            var name = S(p[0]);
            object value = Build(p[1]);
            var property = properties.Where(x => x.Name == name).OrderBy(x => x.DeclaringType == type ? 0 : 1).FirstOrDefault();
            if (property != null) { property.SetValue(target, Convert(value, property.PropertyType), null); continue; }
            var field = fields.First(x => x.Name == name);
            field.SetValue(target, Convert(value, field.FieldType));
          }
          return target;
        }
        case "cycle": { var node2 = new Node { Name = "a" }; node2.Next = new Node { Name = "b", Next = node2 }; return node2; }
        case "selflist": { var l = new List<object>(); l.Add(l); return l; }
        case "repeat": { var shared = new Node { Name = "shared" }; return new object[] { shared, shared }; }
        case "deep": { object value = null; var depth = Int32.Parse(S(list[1]), inv); for (var i = 0; i < depth; i++) value = new object[] { value }; return value; }
        case "deepdict": { object value = 1; var depth = Int32.Parse(S(list[1]), inv); for (var i = 0; i < depth; i++) { var d = new Dictionary<string, object>(); d["a"] = value; value = d; } return value; }
        case "thrower": return new Thrower();
        case "nullableint": return list[1] == null ? (object)null : (int?)Int32.Parse(S(list[1]), inv);
        case "type": return typeof(Sample);
        default: throw new ArgumentException("unknown value kind " + kind);
      }
    }
    static IEnumerable<object> Iterate(object[] items) { foreach (var item in items) yield return item; }
    static object TypedArray(string element, List<object> items) {
      switch (element) {
        case "Int32": return items.Select(x => (int)Build(x)).ToArray();
        case "String": return items.Select(x => (string)Build(x)).ToArray();
        case "Int32[]": return items.Select(x => (int[])Build(x)).ToArray();
        default: return items.Select(Build).ToArray();
      }
    }
    static object Convert(object value, Type type) {
      if (value == null) return null;
      if (type.IsInstanceOfType(value)) return value;
      var underlying = Nullable.GetUnderlyingType(type) ?? type;
      if (underlying.IsEnum) return Enum.ToObject(underlying, value);
      if (underlying == typeof(List<string>) && value is IEnumerable) return ((IEnumerable)value).Cast<string>().ToList();
      if (underlying == typeof(int[]) && value is IEnumerable) return ((IEnumerable)value).Cast<int>().ToArray();
      if (underlying == typeof(IList<string>) && value is IEnumerable) return ((IEnumerable)value).Cast<string>().ToList();
      return System.Convert.ChangeType(value, underlying, CultureInfo.InvariantCulture);
    }
    static double Dbl(string text) {
      switch (text) {
        case "NaN": return Double.NaN;
        case "Infinity": return Double.PositiveInfinity;
        case "-Infinity": return Double.NegativeInfinity;
        case "-0": return -0.0;
        case "MaxValue": return Double.MaxValue;
        case "MinValue": return Double.MinValue;
        case "Epsilon": return Double.Epsilon;
        default: return Double.Parse(text, NumberStyles.Float, CultureInfo.InvariantCulture);
      }
    }

    // ---- results as typed trees ------------------------------------------------------------------------------------
    static string TypeName(Type type) {
      if (type.IsArray) return TypeName(type.GetElementType()) + "[" + new string(',', type.GetArrayRank() - 1) + "]";
      if (!type.IsGenericType) return type.Namespace == "PaqviloJson" ? type.Name : type.FullName;
      var name = type.GetGenericTypeDefinition().FullName;
      name = name.Substring(0, name.IndexOf('`'));
      if (type.Namespace == "PaqviloJson") name = type.Name.Substring(0, type.Name.IndexOf('`'));
      return name + "<" + String.Join(",", type.GetGenericArguments().Select(TypeName).ToArray()) + ">";
    }
    static string Dump(object value, int depth) {
      if (depth > 40) return "\"<depth>\"";
      if (value == null) return "null";
      var type = value.GetType();
      var inv = CultureInfo.InvariantCulture;
      var name = Quote(TypeName(type));
      if (value is string) return "[" + name + "," + Quote((string)value) + "]";
      if (value is bool) return "[" + name + "," + ((bool)value ? "true" : "false") + "]";
      if (value is double) return "[" + name + "," + Quote(((double)value).ToString("G17", inv) + (BitConverter.DoubleToInt64Bits((double)value) == BitConverter.DoubleToInt64Bits(-0.0) ? " (negative zero)" : "")) + "]";
      if (value is float) return "[" + name + "," + Quote(((float)value).ToString("G9", inv)) + "]";
      if (value is decimal) return "[" + name + "," + Quote(((decimal)value).ToString(inv)) + "]";
      if (value is char) return "[" + name + "," + ((int)(char)value).ToString(inv) + "]";
      if (value is DateTime) { var d = (DateTime)value; return "[" + name + "," + Quote(d.Ticks.ToString(inv)) + "," + Quote(d.Kind.ToString()) + "]"; }
      if (value is DateTimeOffset) { var d = (DateTimeOffset)value; return "[" + name + "," + Quote(d.Ticks.ToString(inv)) + "," + Quote(d.Offset.ToString()) + "]"; }
      if (type.IsEnum) return "[" + name + "," + Quote(value.ToString()) + "," + Quote(System.Convert.ToInt64(value, inv).ToString(inv)) + "]";
      if (type.IsPrimitive || value is Guid || value is TimeSpan || value is Uri) return "[" + name + "," + Quote(System.Convert.ToString(value, inv)) + "]";
      if (value is DBNull) return "[" + name + "]";
      var parts = new List<string>();
      if (value is IDictionary) {
        // A Hashtable's order follows string hashes, which modern .NET randomizes per process: its entries are sorted.
        var entries = new List<DictionaryEntry>();
        var walk = ((IDictionary)value).GetEnumerator();
        while (walk.MoveNext()) entries.Add(walk.Entry);
        IEnumerable<DictionaryEntry> ordered = entries;
        if (value is Hashtable) ordered = entries.OrderBy(entry => System.Convert.ToString(entry.Key, inv), StringComparer.Ordinal);
        foreach (var entry in ordered) parts.Add("[" + Dump(entry.Key, depth + 1) + "," + Dump(entry.Value, depth + 1) + "]");
        return "[" + name + ",\"dictionary\",[" + String.Join(",", parts.ToArray()) + "]]";
      }
      if (value is IEnumerable) {
        foreach (var item in (IEnumerable)value) parts.Add(Dump(item, depth + 1));
        return "[" + name + ",\"list\",[" + String.Join(",", parts.ToArray()) + "]]";
      }
      var members = new SortedDictionary<string, string>(StringComparer.Ordinal);
      foreach (var field in type.GetFields(BindingFlags.Public | BindingFlags.Instance)) members[field.Name] = Dump(field.GetValue(value), depth + 1);
      foreach (var property in type.GetProperties(BindingFlags.Public | BindingFlags.Instance)) {
        if (!property.CanRead || property.GetIndexParameters().Length > 0 || members.ContainsKey(property.Name)) continue;
        string dumped;
        try { dumped = Dump(property.GetValue(value, null), depth + 1); } catch (TargetInvocationException error) { dumped = Quote("<throws " + error.InnerException.GetType().FullName + ">"); }
        members[property.Name] = dumped;
      }
      foreach (var pair in members) parts.Add("[" + Quote(pair.Key) + "," + pair.Value + "]");
      return "[" + name + ",\"object\",[" + String.Join(",", parts.ToArray()) + "]]";
    }

    // ---- the driver's own JSON -------------------------------------------------------------------------------------
    static string Quote(string text) {
      var builder = new StringBuilder("\"");
      foreach (var c in text) {
        if (c == '"' || c == '\\') builder.Append('\\').Append(c);
        else if (c < 0x20 || c > 0x7e) builder.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
        else builder.Append(c);
      }
      return builder.Append('"').ToString();
    }
    // Strict JSON; numbers stay their text, objects keep their order (Dictionary), arrays are List<object>.
    sealed class Reader {
      readonly string text; int at;
      public Reader(string text) { this.text = text; }
      public object ReadDocument() { var value = Read(); Space(); if (at != text.Length) throw new FormatException("trailing input"); return value; }
      void Space() { while (at < text.Length && " \t\r\n".IndexOf(text[at]) >= 0) at++; }
      object Read() {
        Space();
        var c = text[at];
        if (c == '{') {
          at++; var map = new Dictionary<string, object>(); Space();
          if (text[at] == '}') { at++; return map; }
          while (true) { Space(); var key = ReadString(); Space(); Expect(':'); map[key] = Read(); Space(); if (text[at] == ',') { at++; continue; } Expect('}'); return map; }
        }
        if (c == '[') {
          at++; var list = new List<object>(); Space();
          if (text[at] == ']') { at++; return list; }
          while (true) { list.Add(Read()); Space(); if (text[at] == ',') { at++; continue; } Expect(']'); return list; }
        }
        if (c == '"') return ReadString();
        if (text.Substring(at).StartsWith("true")) { at += 4; return true; }
        if (text.Substring(at).StartsWith("false")) { at += 5; return false; }
        if (text.Substring(at).StartsWith("null")) { at += 4; return null; }
        var start = at;
        while (at < text.Length && "+-0123456789.eE".IndexOf(text[at]) >= 0) at++;
        if (start == at) throw new FormatException("unexpected " + c);
        return text.Substring(start, at - start);
      }
      void Expect(char c) { if (text[at] != c) throw new FormatException("expected " + c); at++; }
      string ReadString() {
        Expect('"'); var builder = new StringBuilder();
        while (true) {
          var c = text[at++];
          if (c == '"') return builder.ToString();
          if (c != '\\') { builder.Append(c); continue; }
          var e = text[at++];
          switch (e) {
            case 'n': builder.Append('\n'); break;
            case 'r': builder.Append('\r'); break;
            case 't': builder.Append('\t'); break;
            case 'b': builder.Append('\b'); break;
            case 'f': builder.Append('\f'); break;
            case 'u': builder.Append((char)Int32.Parse(text.Substring(at, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture)); at += 4; break;
            default: builder.Append(e); break;
          }
        }
      }
    }
  }
}
