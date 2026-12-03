// Original Paqvilo source. A System.Web.Extensions for the plug-in host on modern .NET (macOS and Linux), which has none:
// a .NET Framework plug-in that uses System.Web.Script.Serialization binds to this assembly instead. It reproduces the
// .NET Framework 4.8 JavaScriptSerializer as recorded by the netfx-json parity surface (mirage/test/parity): its JSON
// dialect, member order, number and date formats, conversions and exception types and messages. The .NET Framework
// behaviour that modern .NET changed is reproduced here rather than inherited: "R" number formatting, the parsing of
// NaN, infinity and overflow, the TypeConverter rules of the primitive types, Guid parsing messages, mscorlib type names
// and the "\r\nParameter name: x" form of argument messages (those exceptions carry no ParamName).
// Only System.Web.Script.Serialization is provided; the rest of System.Web.Extensions (ASP.NET AJAX) is not.
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;

[assembly: AssemblyVersion("4.0.0.0")]
[assembly: AssemblyFileVersion("4.0.0.0")]
[assembly: AssemblyTitle("System.Web.Extensions (Paqvilo compatibility for .NET Framework plug-ins)")]

namespace System.Web.Script.Serialization {
  [AttributeUsage(AttributeTargets.Field | AttributeTargets.Property)]
  public sealed class ScriptIgnoreAttribute : Attribute {
    public bool ApplyToOverrides { get; set; }
  }

  public abstract class JavaScriptTypeResolver {
    public abstract Type ResolveType(string id);
    public abstract string ResolveTypeId(Type type);
  }

  public class SimpleTypeResolver : JavaScriptTypeResolver {
    public override Type ResolveType(string id) {
      if (id == null) throw NetFx.ArgumentNull("typeName");
      return Type.GetType(id);
    }
    public override string ResolveTypeId(Type type) {
      if (type == null) throw NetFx.ArgumentNull("type");
      return NetFx.AssemblyQualifiedName(type);
    }
  }

  public abstract class JavaScriptConverter {
    public abstract IEnumerable<Type> SupportedTypes { get; }
    public abstract object Deserialize(IDictionary<string, object> dictionary, Type type, JavaScriptSerializer serializer);
    public abstract IDictionary<string, object> Serialize(object obj, JavaScriptSerializer serializer);
  }

  public class JavaScriptSerializer {
    internal const string ServerTypeFieldName = "__type";
    internal const int DefaultMaxJsonLength = 2097152;
    internal const int DefaultRecursionLimit = 100;
    internal static readonly long EpochTicks = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks;

    readonly JavaScriptTypeResolver typeResolver;
    readonly Dictionary<Type, JavaScriptConverter> converters = new Dictionary<Type, JavaScriptConverter>();
    int maxJsonLength = DefaultMaxJsonLength;
    int recursionLimit = DefaultRecursionLimit;

    public JavaScriptSerializer() : this(null) { }
    public JavaScriptSerializer(JavaScriptTypeResolver resolver) { typeResolver = resolver; }

    internal JavaScriptTypeResolver TypeResolver { get { return typeResolver; } }

    public int MaxJsonLength {
      get { return maxJsonLength; }
      set { if (value < 1) throw NetFx.ArgumentOutOfRange("Specified argument was out of the range of valid values.", "Value must be a positive integer."); maxJsonLength = value; }
    }

    public int RecursionLimit {
      get { return recursionLimit; }
      set { if (value < 1) throw NetFx.ArgumentOutOfRange("Specified argument was out of the range of valid values.", "RecursionLimit must be a positive integer."); recursionLimit = value; }
    }

    public void RegisterConverters(IEnumerable<JavaScriptConverter> converters) {
      if (converters == null) throw NetFx.ArgumentNull("converters");
      foreach (var converter in converters) {
        var supported = converter.SupportedTypes;
        if (supported == null) continue;
        foreach (var type in supported) {
          if (type == null) throw NetFx.ArgumentNull("key");
          this.converters[type] = converter;
        }
      }
    }

    /// <summary>The converter registered for the type or its nearest base class (never for an interface).</summary>
    internal bool ConverterExistsForType(Type type, out JavaScriptConverter converter) {
      for (; type != null; type = type.BaseType) if (converters.TryGetValue(type, out converter)) return true;
      converter = null;
      return false;
    }

    public T ConvertToType<T>(object obj) { return (T)ObjectConverter.ConvertObjectToType(obj, typeof(T), this); }
    public object ConvertToType(object obj, Type targetType) { return ObjectConverter.ConvertObjectToType(obj, targetType, this); }

    public T Deserialize<T>(string input) { return (T)Deserialize(input, typeof(T)); }
    public object Deserialize(string input, Type targetType) {
      if (input == null) throw NetFx.ArgumentNull("input");
      if (input.Length > MaxJsonLength) throw NetFx.Argument(NetFx.MaxJsonLengthExceeded, "input");
      var parsed = JsonReader.Read(input, RecursionLimit, this);
      return ObjectConverter.ConvertObjectToType(parsed, targetType, this);
    }
    public object DeserializeObject(string input) { return Deserialize(input, null); }

    public string Serialize(object obj) {
      var output = new StringBuilder();
      Serialize(obj, output);
      return output.ToString();
    }
    public void Serialize(object obj, StringBuilder output) {
      new JsonWriter(this, output).WriteValue(obj, 0);
      if (MaxJsonLength > 0 && output.Length > MaxJsonLength) throw new InvalidOperationException(NetFx.MaxJsonLengthExceeded);
    }
  }

  // ---- the .NET Framework's texts and names --------------------------------------------------------------------------
  static class NetFx {
    internal const string MaxJsonLengthExceeded = "Error during serialization or deserialization using the JSON JavaScriptSerializer. The length of the string exceeds the value set on the maxJsonLength property.";
    // The Dataverse sandbox runs the .NET Framework on Windows: its exception texts end lines with CR LF.
    const string NewLine = "\r\n";
    // The .NET Framework assemblies whose types modern .NET forwards from a facade of the same name.
    static readonly string[] Facades = {
      "System, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "System.Core, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "System.Numerics, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "System.Xml, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "System.Xml.Linq, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "System.Data, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
      "System.Runtime.Serialization, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089",
    };
    static readonly ConcurrentDictionary<Type, string> AssemblyNames = new ConcurrentDictionary<Type, string>();

    // The .NET Framework writes a parameter name on a line of its own; modern .NET appends it in parentheses. These
    // exceptions keep the .NET Framework text, so they carry no ParamName.
    internal static ArgumentException Argument(string message, string parameter) { return new ArgumentException(message + NewLine + "Parameter name: " + parameter, (Exception)null); }
    internal static ArgumentNullException ArgumentNull(string parameter) { return new ArgumentNullException("Value cannot be null." + NewLine + "Parameter name: " + parameter, (Exception)null); }
    internal static ArgumentOutOfRangeException ArgumentOutOfRange(string message, string parameter) { return new ArgumentOutOfRangeException(message + NewLine + "Parameter name: " + parameter, (Exception)null); }

    static string AssemblyName(Type type) {
      if (type.IsConstructedGenericType) type = type.GetGenericTypeDefinition();
      return AssemblyNames.GetOrAdd(type, key => Facades.FirstOrDefault(facade => Assembly.Load(facade).GetType(key.FullName, false) == key) ?? key.Assembly.FullName);
    }

    /// <summary>Type.FullName as the .NET Framework writes it: generic arguments name their .NET Framework assembly.</summary>
    internal static string FullName(Type type) {
      if (type.IsArray) return FullName(type.GetElementType()) + "[" + new string(',', type.GetArrayRank() - 1) + "]";
      if (!type.IsGenericType || type.IsGenericTypeDefinition) return type.FullName;
      var definition = type.GetGenericTypeDefinition().FullName;
      return definition + "[" + string.Join(",", type.GetGenericArguments().Select(argument => "[" + AssemblyQualifiedName(argument) + "]")) + "]";
    }

    internal static string AssemblyQualifiedName(Type type) {
      var element = type;
      while (element.HasElementType) element = element.GetElementType();
      return FullName(type) + ", " + AssemblyName(element);
    }

    // ---- numbers as the .NET Framework formats and parses them -------------------------------------------------------
    static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

    // The .NET Framework multiplies 64-bit mantissas to scale the decimal digits it reads (mantissa / 2^64 * 2^exponent). Each
    // step loses a few bits, so some texts read as the neighbouring double; "R" formatting reads its own text back this way.
    struct Scaled { public ulong Mantissa; public int Exponent; }
    static readonly Scaled[] Tens = Powers(0xA000000000000000, 4, 15), Tenths = Powers(0xCCCCCCCCCCCCCCCD, -3, 15),
      Tens16 = Powers(0x8E1BC9BF04000000, 54, 21), Tenths16 = Powers(0xE69594BEC44DE160, -53, 21);
    static Scaled Normalized(ulong mantissa, int exponent) {
      return (mantissa >> 63) == 0 ? new Scaled { Mantissa = mantissa << 1, Exponent = exponent - 1 } : new Scaled { Mantissa = mantissa, Exponent = exponent };
    }
    static Scaled[] Powers(ulong mantissa, int exponent, int count) {
      var powers = new Scaled[count];
      powers[0] = new Scaled { Mantissa = mantissa, Exponent = exponent };
      for (var index = 1; index < count; index++) {
        ulong low, high = Math.BigMul(powers[index - 1].Mantissa, mantissa, out low);
        powers[index] = Normalized(high + (low >> 63), powers[index - 1].Exponent + exponent);
      }
      return powers;
    }
    static Scaled Multiply(Scaled left, Scaled right) {
      ulong leftHigh = left.Mantissa >> 32, leftLow = (uint)left.Mantissa, rightHigh = right.Mantissa >> 32, rightLow = (uint)right.Mantissa;
      return Normalized(leftHigh * rightHigh + (leftHigh * rightLow >> 32) + (leftLow * rightHigh >> 32), left.Exponent + right.Exponent);
    }

    /// <summary>The double the .NET Framework reads for 0.digits * 10^scale. Trailing zeros count as digits.</summary>
    static double ReadDigits(string digits, int scale) {
      if (digits.Length == 0) return 0;
      var used = Math.Min(digits.Length, 18);
      var mantissa = ulong.Parse(digits.Substring(0, used), NumberStyles.None, Invariant);
      var power = scale - used;
      if (Math.Abs(power) >= 352) return power > 0 ? double.PositiveInfinity : 0;
      var shift = System.Numerics.BitOperations.LeadingZeroCount(mantissa);
      var value = new Scaled { Mantissa = mantissa << shift, Exponent = 64 - shift };
      var low = Math.Abs(power) & 15;
      var high = Math.Abs(power) >> 4;
      if (low > 0) value = Multiply(value, (power < 0 ? Tenths : Tens)[low - 1]);
      if (high > 0) value = Multiply(value, (power < 0 ? Tenths16 : Tens16)[high - 1]);
      var bits = value.Mantissa;
      var exponent = value.Exponent + 0x3FE;
      if ((bits & 0x400) != 0) {
        var rounded = bits + 0x3FF + (bits >> 11 & 1);
        if (rounded < bits) { rounded = rounded >> 1 | 0x8000000000000000; exponent++; }
        bits = rounded;
      }
      if (exponent >= 0x7FF) return double.PositiveInfinity;
      if (exponent > 0) return BitConverter.Int64BitsToDouble((long)(((ulong)exponent << 52) + (bits >> 11 & 0xFFFFFFFFFFFFF)));
      if (exponent == -52 && bits >= 0x8000000000000058) return double.Epsilon;
      return exponent <= -52 ? 0 : BitConverter.Int64BitsToDouble((long)(bits >> (12 - exponent)));
    }

    /// <summary>The value the .NET Framework reads for a number text that modern .NET accepts. Zero has no sign.</summary>
    static double ReadNumber(string text) {
      text = text.Trim();
      var digits = new StringBuilder();
      var scale = 0;
      var point = false;
      var at = text[0] == '-' || text[0] == '+' ? 1 : 0;
      for (; at < text.Length; at++) {
        var c = text[at];
        if (c == '.') { point = true; continue; }
        if (c < '0' || c > '9') break;
        if (c == '0' && digits.Length == 0) { if (point) scale--; continue; }
        if (!point) scale++;
        digits.Append(c);
      }
      if (at < text.Length && (text[at] == 'e' || text[at] == 'E')) {
        var down = text[at + 1] == '-';
        var exponent = 0;
        for (at += down || text[at + 1] == '+' ? 2 : 1; at < text.Length && text[at] >= '0' && text[at] <= '9'; at++)
          exponent = Math.Min(exponent * 10 + text[at] - '0', 99999);
        scale += down ? -exponent : exponent;
      }
      var value = ReadDigits(digits.ToString().TrimEnd('0'), scale);
      return value != 0 && text[0] == '-' ? -value : value;
    }

    /// <summary>double.ToString("R"): 15 digits when the .NET Framework reads them back as the same value, else 17. Zero is "0".</summary>
    internal static string Format(double value) { return Format(value, 15, 17, read => read == value); }
    /// <summary>float.ToString("R"): 7 digits when they read back as the same value, else 9. Zero is "0".</summary>
    internal static string Format(float value) { return Format(value, 7, 9, read => (float)read == value); }
    static string Format(double value, int shorter, int longer, Func<double, bool> same) {
      if (double.IsNaN(value)) return "NaN";
      if (double.IsInfinity(value)) return value > 0 ? "Infinity" : "-Infinity";
      if (value == 0) return "0";
      int scale;
      var digits = Digits(value, shorter, out scale);
      var precision = shorter;
      if (!same(value < 0 ? -ReadDigits(digits, scale) : ReadDigits(digits, scale))) digits = Digits(value, precision = longer, out scale);
      return (value < 0 ? "-" : "") + General(digits, scale, precision);
    }

    // The value's decimal digits (0.digits * 10^scale), a half rounded away from zero; modern .NET rounds it to even.
    static string Digits(double value, int precision, out int scale) {
      var text = Math.Abs(value).ToString("E60", Invariant);
      var mark = text.IndexOf('E');
      scale = int.Parse(text.Substring(mark + 1), Invariant) + 1;
      var digits = text.Remove(mark).Remove(1, 1);
      var kept = ulong.Parse(digits.Substring(0, precision), Invariant);
      if (digits[precision] >= '5') kept++;
      var rounded = kept.ToString(Invariant);
      if (rounded.Length > precision) scale++;
      return rounded.Substring(0, precision);
    }
    static string General(string digits, int scale, int precision) {
      digits = digits.TrimEnd('0');
      if (scale > precision || scale < -3)
        return digits.Substring(0, 1) + (digits.Length > 1 ? "." + digits.Substring(1) : "") + "E" + (scale > 0 ? "+" : "-") + Math.Abs(scale - 1).ToString("00", Invariant);
      if (scale <= 0) return "0." + new string('0', -scale) + digits;
      return digits.Length <= scale ? digits.PadRight(scale, '0') : digits.Insert(scale, ".");
    }

    // The .NET Framework reads only its own symbols for NaN and the infinities ("NaN", "Infinity", "-Infinity", after
    // trimming) and refuses a number too large for the type; modern .NET also reads other spellings and rounds an overflow
    // to infinity.
    static bool Symbol(string text) { var trimmed = text.Trim(); return trimmed == "NaN" || trimmed == "Infinity" || trimmed == "-Infinity"; }
    internal static bool TryParseDouble(string text, NumberStyles style, out double value) {
      if (!double.TryParse(text, style, Invariant, out value)) return false;
      if (Symbol(text)) return true;
      if (double.IsNaN(value) || double.IsInfinity(value)) return false;
      value = ReadNumber(text);
      return !double.IsInfinity(value);
    }
    internal static double ParseDouble(string text, NumberStyles style) {
      var value = double.Parse(text, style, Invariant);
      if (Symbol(text)) return value;
      if (!double.IsNaN(value) && !double.IsInfinity(value)) value = ReadNumber(text);
      if (double.IsNaN(value) || double.IsInfinity(value)) throw new OverflowException("Value was either too large or too small for a Double.");
      return value;
    }
    internal static float ParseSingle(string text, NumberStyles style) {
      var value = float.Parse(text, style, Invariant);
      if (Symbol(text)) return value;
      if (!float.IsNaN(value)) value = (float)ReadNumber(text);
      if (float.IsNaN(value) || float.IsInfinity(value)) throw new OverflowException("Value was either too large or too small for a Single.");
      return value;
    }
    /// <summary>decimal.Parse: zero keeps its sign unless the text is a zero without a decimal point.</summary>
    internal static decimal ParseDecimal(string text, NumberStyles style) {
      var value = decimal.Parse(text, style, Invariant);
      if (value != 0 || text.IndexOf('-') < 0) return value;
      var mantissa = text.Split('e', 'E')[0];
      return new decimal(0, 0, 0, text.TrimStart()[0] == '-' && mantissa.IndexOfAny(".123456789".ToCharArray()) >= 0, (byte)(decimal.GetBits(value)[3] >> 16));
    }

    // ---- Guid parsing messages ---------------------------------------------------------------------------------------
    const string GuidLength = "Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).";
    const string GuidCharacters = "Guid string should only contain hexadecimal characters.";
    const string GuidDashes = "Dashes are in the wrong position for GUID parsing.";
    const string GuidUnrecognized = "Unrecognized Guid format.";
    const string GuidDigits = "Could not find any recognizable digits.";
    const string GuidPrefix = "Expected hex 0x in '{0}'.";
    const string GuidComma = "Could not find a comma, or the length between the previous token and the comma was zero (i.e., '0x,'etc.).";
    const string GuidBrace = "Could not find a brace, or the length between the previous token and the brace was zero (i.e., '0x,'etc.).";
    const string GuidBraces = "Expected {0xdddddddd, etc}.";
    static bool Hex(string text) { foreach (var c in text) if (!Uri.IsHexDigit(c)) return false; return true; }

    /// <summary>new Guid(text): the formats modern .NET reads, with the .NET Framework's message for an error.</summary>
    internal static Guid ParseGuid(string text) {
      Guid value;
      if (Guid.TryParse(text, out value)) return value;
      var trimmed = text.Trim();
      if (trimmed.Length == 0) throw new FormatException(GuidUnrecognized);
      if (trimmed.IndexOf('-') >= 0) throw new FormatException(DashedGuidError(trimmed));
      if (trimmed.IndexOf('{') >= 0) throw BracedGuidError(string.Concat(trimmed.Where(c => !char.IsWhiteSpace(c))));
      throw new FormatException(trimmed.Length == 32 ? GuidCharacters : GuidLength);
    }
    static string DashedGuidError(string text) {
      if (text[0] == '{' || text[0] == '(') {
        if (text.Length != 38 || text[37] != (text[0] == '{' ? '}' : ')')) return GuidLength;
        text = text.Substring(1, 36);
      }
      if (text.Length != 36) return GuidLength;
      if (text[8] != '-' || text[13] != '-' || text[18] != '-' || text[23] != '-') return GuidDashes;
      var blocks = text.Split('-');
      var invalid = Array.FindIndex(blocks, block => !Hex(block));
      if (invalid >= 0 && !Uri.IsHexDigit(blocks[invalid][0])) return GuidDigits;
      return invalid == 4 ? GuidLength : GuidCharacters;
    }
    // "{0xdddddddd,0xdddd,0xdddd,{0xdd,0xdd,0xdd,0xdd,0xdd,0xdd,0xdd,0xdd}}", read number by number up to the error.
    static Exception BracedGuidError(string text) {
      if (text[0] != '{') return new FormatException(GuidBraces);
      var at = 1;
      for (var number = 0; number < 11; number++) {
        if (number == 3 && (at >= text.Length || text[at++] != '{')) return new FormatException(GuidBraces);
        if (string.Compare(text, at, "0x", 0, 2, StringComparison.OrdinalIgnoreCase) != 0) return new FormatException(GuidPrefix);
        var end = text.IndexOf(number == 10 ? '}' : ',', at + 2);
        if (end <= at + 2) return new FormatException(number == 10 ? GuidBrace : GuidComma);
        var digits = text.Substring(at + 2, end - at - 2);
        if (!Uri.IsHexDigit(digits[0])) return new FormatException(GuidDigits);
        if (!Hex(digits)) return new FormatException(GuidCharacters);
        digits = digits.TrimStart('0');
        if (digits.Length > 8) return new OverflowException("Value was either too large or too small for a UInt32.");
        if (number > 2 && digits.Length > 2) return new FormatException("Value was either too large or too small for an unsigned byte.");
        at = end + 1;
      }
      return new FormatException(at >= text.Length || text[at] != '}' ? "Could not find the ending brace." : "Additional non-parsable characters are at the end of the string.");
    }
  }

  // ---- writing ---------------------------------------------------------------------------------------------------------
  sealed class JsonWriter {
    readonly JavaScriptSerializer serializer;
    readonly StringBuilder output;
    HashSet<object> inUse;
    public JsonWriter(JavaScriptSerializer serializer, StringBuilder output) { this.serializer = serializer; this.output = output; }

    public void WriteValue(object value, int depth, MemberInfo member = null) {
      if (++depth > serializer.RecursionLimit) throw new ArgumentException("RecursionLimit exceeded.");
      JavaScriptConverter converter;
      if (value != null && serializer.ConverterExistsForType(value.GetType(), out converter)) {
        var members = converter.Serialize(value, serializer);
        if (serializer.TypeResolver != null) {
          var id = serializer.TypeResolver.ResolveTypeId(value.GetType());
          if (id != null) members[JavaScriptSerializer.ServerTypeFieldName] = id;
        }
        // A converter's members are written as a new serialization (its own depth and reference tracking).
        output.Append(serializer.Serialize(members));
        return;
      }
      WriteValueInternal(value, depth, member);
    }

    void WriteValueInternal(object value, int depth, MemberInfo member) {
      if (value == null || value is DBNull) { output.Append("null"); return; }
      var text = value as string;
      if (text != null) { WriteString(text); return; }
      if (value is char) { var c = (char)value; if (c == '\0') output.Append("null"); else WriteString(c.ToString()); return; }
      if (value is bool) { output.Append((bool)value ? "true" : "false"); return; }
      if (value is DateTime) { WriteDate((DateTime)value); return; }
      if (value is DateTimeOffset) { WriteDate(((DateTimeOffset)value).UtcDateTime); return; }
      if (value is Guid) { WriteString(((Guid)value).ToString()); return; }
      var uri = value as Uri;
      // A Uri is written between quotes as it is, without escaping, as the .NET Framework writes it.
      if (uri != null) { output.Append('"').Append(UriText(uri)).Append('"'); return; }
      if (value is double) { output.Append(NetFx.Format((double)value)); return; }
      if (value is float) { output.Append(NetFx.Format((float)value)); return; }
      var type = value.GetType();
      if (type.IsPrimitive || value is decimal) {
        var convertible = value as IConvertible;
        output.Append(convertible != null ? convertible.ToString(CultureInfo.InvariantCulture) : value.ToString());
        return;
      }
      if (type.IsEnum) {
        var underlying = Enum.GetUnderlyingType(type);
        if (underlying == typeof(long) || underlying == typeof(ulong)) throw new InvalidOperationException((member == null ? "" : "Cannot serialize member '" + member.Name + "' on type '" + NetFx.FullName(member.ReflectedType) + "'. ") + "Enums based on System.Int64 or System.UInt64 are not JSON-serializable because JavaScript does not support the necessary precision.");
        output.Append(((Enum)value).ToString("D"));
        return;
      }
      if (inUse == null) inUse = new HashSet<object>(ReferenceEqualityComparer.Instance);
      else if (inUse.Contains(value)) throw Circular(NetFx.FullName(type));
      // Reflection objects refer back to themselves on the .NET Framework. On modern .NET one of their properties throws first.
      if (value is Type) throw Circular("System.Reflection.RuntimeModule");
      if (value is MethodBase) throw Circular("System.RuntimeType");
      inUse.Add(value);
      try {
        var dictionary = value as IDictionary;
        if (dictionary != null) { WriteDictionary(dictionary, depth); return; }
        if (value is TimeSpan) { WriteTimeSpan((TimeSpan)value, depth); return; }
        var sequence = value as IEnumerable;
        if (sequence != null) { WriteSequence(sequence, depth); return; }
        WriteObject(value, type, depth);
      } finally {
        inUse.Remove(value);
      }
    }

    static InvalidOperationException Circular(string type) {
      return new InvalidOperationException("A circular reference was detected while serializing an object of type '" + type + "'.");
    }

    // A relative address is written escaped, as the .NET Framework's serialization form of a Uri is.
    static string UriText(Uri uri) {
      if (uri.IsAbsoluteUri) return uri.GetComponents(UriComponents.SerializationInfoString, UriFormat.UriEscaped);
#pragma warning disable SYSLIB0013
      var escaped = Uri.EscapeUriString(uri.OriginalString);
#pragma warning restore SYSLIB0013
      // An escape the address already has stays as it is.
      return Regex.Replace(escaped, "%25([0-9A-Fa-f]{2})", "%$1");
    }

    void WriteDate(DateTime value) {
      output.Append("\"\\/Date(");
      output.Append(((value.ToUniversalTime().Ticks - JavaScriptSerializer.EpochTicks) / 10000).ToString(CultureInfo.InvariantCulture));
      output.Append(")\\/\"");
    }

    internal static void QuoteString(string text, StringBuilder output) {
      output.Append('"');
      foreach (var c in text) {
        switch (c) {
          case '"': output.Append("\\\""); break;
          case '\\': output.Append("\\\\"); break;
          case '\b': output.Append("\\b"); break;
          case '\t': output.Append("\\t"); break;
          case '\n': output.Append("\\n"); break;
          case '\f': output.Append("\\f"); break;
          case '\r': output.Append("\\r"); break;
          default:
            if (c < ' ' || c == '<' || c == '>' || c == '&' || c == '\'' || c == '\u0085' || c == (char)0x2028 || c == (char)0x2029)
              output.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else output.Append(c);
            break;
        }
      }
      output.Append('"');
    }
    void WriteString(string text) { QuoteString(text, output); }

    void WriteDictionary(IDictionary dictionary, int depth) {
      output.Append('{');
      var first = true;
      var typeWritten = false;
      if (dictionary.Contains(JavaScriptSerializer.ServerTypeFieldName)) {
        first = false;
        typeWritten = true;
        WriteMember(JavaScriptSerializer.ServerTypeFieldName, dictionary[JavaScriptSerializer.ServerTypeFieldName], depth);
      }
      foreach (DictionaryEntry entry in dictionary) {
        var key = entry.Key as string;
        if (key == null) throw new ArgumentException("Type '" + NetFx.FullName(dictionary.GetType()) + "' is not supported for serialization/deserialization of a dictionary, keys must be strings or objects.");
        if (typeWritten && string.Equals(key, JavaScriptSerializer.ServerTypeFieldName, StringComparison.Ordinal)) continue;
        if (!first) output.Append(',');
        WriteMember(key, entry.Value, depth);
        first = false;
      }
      output.Append('}');
    }

    void WriteMember(string name, object value, int depth, MemberInfo member = null) {
      WriteString(name);
      output.Append(':');
      WriteValue(value, depth, member);
    }

    void WriteSequence(IEnumerable sequence, int depth) {
      output.Append('[');
      var first = true;
      foreach (var item in sequence) {
        if (!first) output.Append(',');
        WriteValue(item, depth);
        first = false;
      }
      output.Append(']');
    }

    // TimeSpan has more properties on modern .NET; these are the .NET Framework's, with its arithmetic.
    void WriteTimeSpan(TimeSpan value, int depth) {
      const double millisecondsPerTick = 1.0 / TimeSpan.TicksPerMillisecond, secondsPerTick = 1.0 / TimeSpan.TicksPerSecond,
        minutesPerTick = 1.0 / TimeSpan.TicksPerMinute, hoursPerTick = 1.0 / TimeSpan.TicksPerHour, daysPerTick = 1.0 / TimeSpan.TicksPerDay;
      const long maxMilliseconds = long.MaxValue / TimeSpan.TicksPerMillisecond, minMilliseconds = long.MinValue / TimeSpan.TicksPerMillisecond;
      long ticks = value.Ticks;
      double milliseconds = ticks * millisecondsPerTick;
      if (milliseconds > maxMilliseconds) milliseconds = maxMilliseconds;
      else if (milliseconds < minMilliseconds) milliseconds = minMilliseconds;
      var members = new object[] {
        "Ticks", ticks, "Days", value.Days, "Hours", value.Hours, "Milliseconds", value.Milliseconds, "Minutes", value.Minutes,
        "Seconds", value.Seconds, "TotalDays", ticks * daysPerTick, "TotalHours", ticks * hoursPerTick,
        "TotalMilliseconds", milliseconds, "TotalMinutes", ticks * minutesPerTick, "TotalSeconds", ticks * secondsPerTick,
      };
      output.Append('{');
      for (var index = 0; index < members.Length; index += 2) {
        if (index > 0) output.Append(',');
        WriteMember((string)members[index], members[index + 1], depth);
      }
      output.Append('}');
    }

    void WriteObject(object value, Type type, int depth) {
      var first = true;
      output.Append('{');
      if (serializer.TypeResolver != null) {
        var id = serializer.TypeResolver.ResolveTypeId(type);
        if (id != null) { WriteMember(JavaScriptSerializer.ServerTypeFieldName, id, depth); first = false; }
      }
      foreach (var field in Members.Fields(type)) {
        if (Members.Ignored(field)) continue;
        if (!first) output.Append(',');
        WriteMember(field.Name, field.GetValue(value), depth, field);
        first = false;
      }
      foreach (var property in Members.Properties(type)) {
        if (Members.Ignored(property)) continue;
        var getter = property.GetGetMethod();
        if (getter == null || getter.GetParameters().Length > 0) continue;
        if (!first) output.Append(',');
        WriteMember(property.Name, getter.Invoke(value, null), depth, property);
        first = false;
      }
      output.Append('}');
    }
  }

  // The public instance members of a type in the .NET Framework's order: the most derived type's own members first, each
  // type's in declaration (metadata) order.
  static class Members {
    static readonly Dictionary<Type, FieldInfo[]> fields = new Dictionary<Type, FieldInfo[]>();
    static readonly Dictionary<Type, PropertyInfo[]> properties = new Dictionary<Type, PropertyInfo[]>();

    // Classes whose properties modern .NET declares in another order than the .NET Framework.
    static readonly Dictionary<Type, string[]> Declared = new Dictionary<Type, string[]> {
      { typeof(Exception), new[] { "Message", "Data", "InnerException", "TargetSite", "StackTrace", "HelpLink", "Source", "HResult" } },
      { typeof(UriBuilder), new[] { "Fragment", "Host", "Password", "Path", "Port", "Query", "Scheme", "Uri", "UserName" } },
    };
    static int Position(MemberInfo member) {
      string[] names;
      return Declared.TryGetValue(member.DeclaringType, out names) ? Array.IndexOf(names, member.Name) : 0;
    }
    static int Depth(Type type, Type declaring) { var depth = 0; for (var t = type; t != null && t != declaring; t = t.BaseType) depth++; return depth; }
    static T[] Ordered<T>(Type type, IEnumerable<T> members) where T : MemberInfo {
      return members.OrderBy(member => Depth(type, member.DeclaringType)).ThenBy(Position).ThenBy(member => member.MetadataToken).ToArray();
    }
    internal static FieldInfo[] Fields(Type type) {
      lock (fields) {
        FieldInfo[] list;
        if (!fields.TryGetValue(type, out list)) fields[type] = list = Ordered(type, type.GetFields(BindingFlags.Public | BindingFlags.Instance));
        return list;
      }
    }
    internal static PropertyInfo[] Properties(Type type) {
      lock (properties) {
        PropertyInfo[] list;
        if (!properties.TryGetValue(type, out list)) properties[type] = list = Ordered(type, type.GetProperties(BindingFlags.Public | BindingFlags.Instance));
        return list;
      }
    }

    internal static bool Ignored(MemberInfo member) {
      if (member.IsDefined(typeof(ScriptIgnoreAttribute), false)) return true;
      // An override is also ignored when the nearest base declaration that carries [ScriptIgnore] sets ApplyToOverrides.
      var property = member as PropertyInfo;
      var accessor = property == null ? null : property.GetGetMethod(true) ?? property.GetSetMethod(true);
      if (accessor == null || accessor.GetBaseDefinition() == accessor) return false;
      var rootType = accessor.GetBaseDefinition().DeclaringType;
      for (var type = property.DeclaringType.BaseType; type != null; type = type.BaseType) {
        var declared = type.GetProperties(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly)
          .FirstOrDefault(candidate => candidate.Name == property.Name && candidate.GetIndexParameters().Length == 0);
        if (declared != null) {
          var attribute = (ScriptIgnoreAttribute)Attribute.GetCustomAttribute(declared, typeof(ScriptIgnoreAttribute), false);
          if (attribute != null) return attribute.ApplyToOverrides;
        }
        if (type == rootType) break;
      }
      return false;
    }
  }

  // ---- reading ---------------------------------------------------------------------------------------------------------
  sealed class JsonReader {
    readonly string text;
    int index;
    readonly int depthLimit;
    readonly JavaScriptSerializer serializer;
    static readonly Regex DatePattern = new Regex("^\"\\\\/Date\\((?<ticks>-?[0-9]+)(?:[a-zA-Z]|(?:\\+|-)[0-9]{4})?\\)\\\\/\"", RegexOptions.CultureInvariant);
    const string DatePrefix = "\"\\/Date(";

    JsonReader(string text, int depthLimit, JavaScriptSerializer serializer) { this.text = text; this.depthLimit = depthLimit; this.serializer = serializer; }

    internal static object Read(string input, int depthLimit, JavaScriptSerializer serializer) {
      var reader = new JsonReader(input, depthLimit, serializer);
      var result = reader.ReadValue(0);
      if (reader.NextNonSpace() != null) throw new ArgumentException("Invalid JSON primitive: " + reader.Rest() + ".");
      return result;
    }

    // The cursor, as the .NET Framework reader moves it: error texts name its position.
    char? Next() { return index < text.Length ? text[index++] : (char?)null; }
    string Next(int count) { if (index + count > text.Length) return null; var part = text.Substring(index, count); index += count; return part; }
    void Back() { if (index > 0) index--; }
    void Back(int count) { index = index - count >= 0 ? index - count : 0; }
    char? NextNonSpace() { char? c; while ((c = Next()) != null) if (!char.IsWhiteSpace(c.Value)) return c; return null; }
    string Rest() { return index < text.Length ? text.Substring(index) : string.Empty; }
    ArgumentException Error(string message) { return new ArgumentException(message + " (" + index.ToString(CultureInfo.InvariantCulture) + "): " + text); }

    object ReadValue(int depth) {
      if (++depth > depthLimit) throw Error("RecursionLimit exceeded.");
      var c = NextNonSpace();
      if (c == null) return null;
      Back();
      if (NextIsDate()) return ReadDate();
      if (c == '{') {
        var members = ReadObject(depth);
        if (members.ContainsKey(JavaScriptSerializer.ServerTypeFieldName)) return ObjectConverter.ConvertObjectToType(members, null, serializer);
        return members;
      }
      if (c == '[') return ReadArray(depth);
      if (c == '"' || c == '\'') return ReadString();
      return ReadPrimitive();
    }

    bool NextIsDate() {
      var next = Next(DatePrefix.Length);
      if (next == null) return false;
      Back(DatePrefix.Length);
      return string.Equals(next, DatePrefix, StringComparison.Ordinal);
    }

    object ReadDate() {
      var match = DatePattern.Match(Rest());
      long milliseconds;
      if (!long.TryParse(match.Groups["ticks"].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out milliseconds)) return ReadString();
      Next(match.Length);
      // Unchecked, as on the .NET Framework: an out-of-range count of milliseconds wraps.
      var ticks = unchecked(milliseconds * 10000 + JavaScriptSerializer.EpochTicks);
      if (ticks < DateTime.MinValue.Ticks || ticks > DateTime.MaxValue.Ticks)
        throw NetFx.ArgumentOutOfRange("Ticks must be between DateTime.MinValue.Ticks and DateTime.MaxValue.Ticks.", "ticks");
      return new DateTime(ticks, DateTimeKind.Utc);
    }

    Dictionary<string, object> ReadObject(int depth) {
      Dictionary<string, object> members = null;
      var c = Next();
      if (c != '{') throw Error("Invalid object passed in, '{' expected.");
      while ((c = NextNonSpace()) != null) {
        Back();
        if (c == ':') throw Error("Invalid object passed in, member name expected.");
        string name = null;
        if (c != '}') {
          name = ReadMemberName();
          c = NextNonSpace();
          if (c != ':') throw Error("Invalid object passed in, ':' or '}' expected.");
        }
        if (members == null) {
          members = new Dictionary<string, object>();
          if (name == null) { NextNonSpace(); break; }
        }
        members[name] = ReadValue(depth);
        c = NextNonSpace();
        if (c == '}') break;
        if (c != ',') throw Error("Invalid object passed in, ':' or '}' expected.");
      }
      if (c != '}') throw Error("Invalid object passed in, ':' or '}' expected.");
      return members;
    }

    string ReadMemberName() {
      var c = NextNonSpace();
      if (c == null) return null;
      Back();
      if (c == '"' || c == '\'') return ReadString();
      return ReadToken();
    }

    ArrayList ReadArray(int depth) {
      var list = new ArrayList();
      var c = Next();
      if (c != '[') throw Error("Invalid array passed in, '[' expected.");
      var expectMore = false;
      while ((c = NextNonSpace()) != null && c != ']') {
        Back();
        list.Add(ReadValue(depth));
        expectMore = false;
        c = NextNonSpace();
        if (c == ']') break;
        expectMore = true;
        if (c != ',') throw Error("Invalid array passed in, ',' expected.");
      }
      if (expectMore) throw Error("Invalid array passed in, extra trailing ','.");
      if (c != ']') throw Error("Invalid array passed in, ']' expected.");
      return list;
    }

    string ReadString() {
      var quote = Next();
      var builder = new StringBuilder();
      while (true) {
        var c = Next();
        if (c == null) throw Error("Unterminated string passed in.");
        if (c == '\\') {
          c = Next();
          if (c == null) throw Error("Unterminated string passed in.");
          switch (c.Value) {
            case 'b': builder.Append('\b'); break;
            case 't': builder.Append('\t'); break;
            case 'n': builder.Append('\n'); break;
            case 'f': builder.Append('\f'); break;
            case 'r': builder.Append('\r'); break;
            case '"': case '\'': case '\\': case '/': builder.Append(c.Value); break;
            case 'u': {
              var hex = Next(4);
              if (hex == null) throw NetFx.ArgumentNull("String");
              int code;
              if (!int.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code)) throw new FormatException("Input string was not in a correct format.");
              builder.Append((char)code);
              break;
            }
            default: throw Error("Unrecognized escape sequence.");
          }
          continue;
        }
        if (c == quote) return builder.ToString();
        builder.Append(c.Value);
      }
    }

    string ReadToken() {
      var builder = new StringBuilder();
      char? c;
      while ((c = Next()) != null) {
        if (char.IsLetterOrDigit(c.Value) || c == '.' || c == '-' || c == '_' || c == '+') builder.Append(c.Value);
        else { Back(); break; }
      }
      return builder.ToString();
    }

    object ReadPrimitive() {
      var token = ReadToken();
      if (token == "null") return null;
      if (token == "true") return true;
      if (token == "false") return false;
      var invariant = CultureInfo.InvariantCulture;
      var hasPoint = token.IndexOf('.') >= 0;
      var hasExponent = token.LastIndexOf("e", StringComparison.OrdinalIgnoreCase) >= 0;
      if (!hasExponent) {
        if (!hasPoint) {
          int whole;
          if (int.TryParse(token, NumberStyles.Integer, invariant, out whole)) return whole;
          long wide;
          if (long.TryParse(token, NumberStyles.Integer, invariant, out wide)) return wide;
        }
        decimal exact;
        if (decimal.TryParse(token, NumberStyles.Number, invariant, out exact)) return exact;
      }
      double real;
      if (NetFx.TryParseDouble(token, NumberStyles.Float, out real)) return real;
      throw new ArgumentException("Invalid JSON primitive: " + token + ".");
    }
  }

  // ---- conversion to a requested type ----------------------------------------------------------------------------------
  static class ObjectConverter {
    static readonly Type[] NoTypes = new Type[0];

    internal static object ConvertObjectToType(object value, Type type, JavaScriptSerializer serializer) {
      object converted;
      ConvertMain(value, type, serializer, out converted);
      return converted;
    }

    static bool NonNullableValueType(Type type) {
      return type != null && type.IsValueType && !(type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Nullable<>));
    }

    static void ConvertMain(object value, Type type, JavaScriptSerializer serializer, out object converted) {
      if (value == null) {
        if (type == typeof(char)) { converted = '\0'; return; }
        if (NonNullableValueType(type)) throw new InvalidOperationException("Cannot convert null to a value type.");
        converted = null;
        return;
      }
      if (value.GetType() == type) { converted = value; return; }
      ConvertInternal(value, type, serializer, out converted);
    }

    static void ConvertInternal(object value, Type type, JavaScriptSerializer serializer, out object converted) {
      var dictionary = value as IDictionary<string, object>;
      if (dictionary != null) { ConvertDictionary(dictionary, type, serializer, out converted); return; }
      var list = value as IList;
      if (list != null) { converted = ConvertList(list, type, serializer); return; }
      if (type == null || value.GetType() == type) { converted = value; return; }
      if (Primitives.Handles(type)) { converted = Primitives.Convert(value, type); return; }
      // Version has a converter on modern .NET only.
      var converter = type == typeof(Version) ? new TypeConverter() : TypeDescriptor.GetConverter(type);
      if (converter.CanConvertFrom(value.GetType())) { converted = converter.ConvertFrom(null, CultureInfo.InvariantCulture, value); return; }
      if (converter.CanConvertFrom(typeof(string))) { converted = converter.ConvertFromInvariantString(Primitives.InvariantText(value)); return; }
      if (type.IsAssignableFrom(value.GetType())) { converted = value; return; }
      throw new InvalidOperationException(string.Format(CultureInfo.InvariantCulture, "Cannot convert object of type '{0}' to type '{1}'", value.GetType(), type));
    }

    static bool GenericDictionary(Type type) {
      if (type == null || !type.IsGenericType) return false;
      if (!typeof(IDictionary).IsAssignableFrom(type) && type.GetGenericTypeDefinition() != typeof(IDictionary<,>)) return false;
      return type.GetGenericArguments().Length == 2;
    }

    static bool ClientInstantiatable(Type type, JavaScriptSerializer serializer) {
      if (type == null || type.IsAbstract || type.IsInterface || type.IsArray || type == typeof(object)) return false;
      JavaScriptConverter converter;
      if (serializer.ConverterExistsForType(type, out converter)) return true;
      if (type.IsValueType) return true;
      return type.GetConstructor(BindingFlags.Public | BindingFlags.Instance, null, NoTypes, null) != null;
    }

    static void ConvertDictionary(IDictionary<string, object> dictionary, Type type, JavaScriptSerializer serializer, out object converted) {
      var targetType = type;
      string serverTypeName = null;
      object target = dictionary;
      object typeValue;
      if (dictionary.TryGetValue(JavaScriptSerializer.ServerTypeFieldName, out typeValue)) {
        ConvertMain(typeValue, typeof(string), serializer, out typeValue);
        serverTypeName = (string)typeValue;
        if (serverTypeName != null) {
          if (serializer.TypeResolver != null) {
            targetType = serializer.TypeResolver.ResolveType(serverTypeName);
            if (targetType == null) throw new InvalidOperationException();
          }
          dictionary.Remove(JavaScriptSerializer.ServerTypeFieldName);
        }
      }
      JavaScriptConverter converter;
      if (targetType != null && serializer.ConverterExistsForType(targetType, out converter)) {
        converted = converter.Deserialize(dictionary, targetType, serializer);
        return;
      }
      if (serverTypeName != null || ClientInstantiatable(targetType, serializer)) target = Instantiate(targetType);
      var names = new List<string>(dictionary.Keys);
      if (GenericDictionary(type)) {
        var arguments = type.GetGenericArguments();
        if (arguments[0] != typeof(string) && arguments[0] != typeof(object))
          throw new InvalidOperationException("Type '" + NetFx.FullName(type) + "' is not supported for serialization/deserialization of a dictionary, keys must be strings or objects.");
        var result = ClientInstantiatable(type, serializer) ? (IDictionary)Activator.CreateInstance(type) : (IDictionary)Activator.CreateInstance(typeof(Dictionary<,>).MakeGenericType(arguments[0], arguments[1]));
        foreach (var name in names) {
          object member;
          ConvertMain(dictionary[name], arguments[1], serializer, out member);
          result[name] = member;
        }
        converted = result;
        return;
      }
      if (type != null && !type.IsAssignableFrom(target.GetType())) {
        if (type.GetConstructor(BindingFlags.Public | BindingFlags.Instance, null, NoTypes, null) == null)
          throw new MissingMethodException("No parameterless constructor defined for type of '" + NetFx.FullName(type) + "'.");
        throw new InvalidOperationException(string.Format(CultureInfo.InvariantCulture, "Cannot convert object of type '{0}' to type '{1}'", target.GetType(), type));
      }
      foreach (var name in names) Assign(dictionary[name], target, name, serializer);
      converted = target;
    }

    // Activator.CreateInstance with the .NET Framework's failures and texts: a missing type is an ArgumentNullException,
    // an interface, an abstract class or a class without a public parameterless constructor a MissingMethodException.
    static object Instantiate(Type type) {
      if (type == null) throw NetFx.ArgumentNull("type");
      if (type.IsInterface) throw new MissingMethodException("Cannot create an instance of an interface.");
      if (type.IsAbstract) throw new MissingMethodException("Cannot create an abstract class.");
      if (!type.IsValueType && type.GetConstructor(BindingFlags.Public | BindingFlags.Instance, null, NoTypes, null) == null)
        throw new MissingMethodException("No parameterless constructor defined for this object.");
      return Activator.CreateInstance(type);
    }

    static void Assign(object value, object target, string name, JavaScriptSerializer serializer) {
      var dictionary = target as IDictionary;
      if (dictionary != null) {
        ConvertMain(value, null, serializer, out value);
        dictionary[name] = value;
        return;
      }
      var type = target.GetType();
      var property = type.GetProperty(name, BindingFlags.IgnoreCase | BindingFlags.Public | BindingFlags.Instance);
      if (property != null) {
        var setter = property.GetSetMethod();
        if (setter != null) {
          ConvertMain(value, property.PropertyType, serializer, out value);
          setter.Invoke(target, new[] { value });
          return;
        }
      }
      var field = type.GetField(name, BindingFlags.IgnoreCase | BindingFlags.Public | BindingFlags.Instance);
      if (field != null) {
        ConvertMain(value, field.FieldType, serializer, out value);
        field.SetValue(target, value);
      }
    }

    static IList ConvertList(IList list, Type type, JavaScriptSerializer serializer) {
      if (type == null || type == typeof(object) || type.IsArray || type == typeof(ArrayList) || type == typeof(IEnumerable) || type == typeof(IList) || type == typeof(ICollection)) {
        var elementType = typeof(object);
        if (type != null && type != typeof(object)) elementType = type.GetElementType() ?? typeof(object);
        var items = new ArrayList();
        foreach (var item in list) {
          object converted;
          ConvertMain(item, elementType, serializer, out converted);
          items.Add(converted);
        }
        return type == null || type == typeof(object) || type.IsArray ? (IList)items.ToArray(elementType) : items;
      }
      if (type.IsGenericType && type.GetGenericArguments().Length == 1) {
        var argument = type.GetGenericArguments()[0];
        if (typeof(IEnumerable<>).MakeGenericType(argument).IsAssignableFrom(type)) {
          var result = ClientInstantiatable(type, serializer) && typeof(IList).IsAssignableFrom(type)
            ? (IList)Activator.CreateInstance(type)
            : (IList)Activator.CreateInstance(typeof(List<>).MakeGenericType(argument));
          foreach (var item in list) {
            object converted;
            ConvertMain(item, argument, serializer, out converted);
            result.Add(converted);
          }
          return result;
        }
      } else if (ClientInstantiatable(type, serializer) && typeof(IList).IsAssignableFrom(type)) {
        var result = (IList)Activator.CreateInstance(type);
        foreach (var item in list) {
          object converted;
          ConvertMain(item, null, serializer, out converted);
          result.Add(converted);
        }
        return result;
      }
      throw new InvalidOperationException("Type '" + NetFx.FullName(type) + "' is not supported for deserialization of an array.");
    }
  }

  // ---- the .NET Framework TypeConverters of the types JSON values become ----------------------------------------------
  // Modern .NET changed several of them (the exception type of a failed number, overflow to infinity, the parsing of
  // symbols), so the .NET Framework rules are applied here instead of TypeDescriptor's.
  static class Primitives {
    static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
    static readonly HashSet<Type> Types = new HashSet<Type> {
      typeof(string), typeof(bool), typeof(char), typeof(byte), typeof(sbyte), typeof(short), typeof(ushort), typeof(int),
      typeof(uint), typeof(long), typeof(ulong), typeof(float), typeof(double), typeof(decimal), typeof(DateTime),
      typeof(DateTimeOffset), typeof(TimeSpan), typeof(Guid), typeof(Uri),
    };

    internal static bool Handles(Type type) {
      var underlying = Nullable.GetUnderlyingType(type);
      if (underlying != null) return Handles(underlying);
      return Types.Contains(type) || type.IsEnum;
    }

    internal static object Convert(object value, Type type) {
      var underlying = Nullable.GetUnderlyingType(type);
      if (underlying != null) {
        // NullableConverter: its own type passes through, an empty string is null, the rest is the underlying type's.
        if (value.GetType() == underlying) return value;
        var empty = value as string;
        if (empty != null && empty.Length == 0) return null;
        return Convert(value, underlying);
      }
      if (type == typeof(Uri) && value is Uri) return value;
      var text = value as string ?? InvariantText(value);
      return FromString(text, type);
    }

    /// <summary>The source TypeConverter's invariant text; a DateTime is written in universal "u" form.</summary>
    internal static string InvariantText(object value) {
      if (value is DateTime) return ((DateTime)value).ToUniversalTime().ToString("u", Invariant);
      if (value is double) return NetFx.Format((double)value);
      if (value is float) return NetFx.Format((float)value);
      if (value is decimal) return ((decimal)value).ToString("G", Invariant);
      if (value is char) return (char)value == '\0' ? string.Empty : value.ToString();
      var uri = value as Uri;
      if (uri != null) return uri.OriginalString;
      if (value is bool || value is Enum || value is Guid || value is TimeSpan) return value.ToString();
      var convertible = value as IConvertible;
      if (convertible != null && value.GetType().IsPrimitive) return convertible.ToString(Invariant);
      return TypeDescriptor.GetConverter(value).ConvertToInvariantString(value);
    }

    static Exception Invalid(string text, string typeName, Exception cause) {
      return new Exception(text + " is not a valid value for " + typeName + ".", cause);
    }
    static FormatException InvalidFormat(string text, string typeName, Exception cause) {
      return new FormatException(text + " is not a valid value for " + typeName + ".", cause);
    }

    static object FromString(string value, Type type) {
      if (type == typeof(string)) return value;
      if (type.IsEnum) return EnumFromString(value, type);
      var text = value.Trim();
      if (type == typeof(bool)) {
        try { return bool.Parse(text); } catch (FormatException error) { throw InvalidFormat(value, "Boolean", error); }
      }
      if (type == typeof(char)) {
        var chars = value.Length > 1 ? text : value;
        if (chars.Length == 0) return '\0';
        if (chars.Length != 1) throw new FormatException(chars + " is not a valid value for Char.");
        return chars[0];
      }
      if (type == typeof(DateTime)) {
        if (text.Length == 0) return DateTime.MinValue;
        try { return DateTime.Parse(text, DateTimeFormatInfo.InvariantInfo); } catch (FormatException error) { throw InvalidFormat(value, "DateTime", error); }
      }
      if (type == typeof(DateTimeOffset)) {
        if (text.Length == 0) return DateTimeOffset.MinValue;
        try { return DateTimeOffset.Parse(text, DateTimeFormatInfo.InvariantInfo); } catch (FormatException error) { throw InvalidFormat(value, "DateTimeOffset", error); }
      }
      if (type == typeof(TimeSpan)) {
        try { return TimeSpan.Parse(text, Invariant); }
        catch (FormatException error) { throw InvalidFormat(value, "TimeSpan", error); }
        catch (OverflowException) { throw new OverflowException("The TimeSpan could not be parsed because at least one of the numeric components is out of range or contains too many digits."); }
      }
      if (type == typeof(Guid)) return NetFx.ParseGuid(text);
      if (type == typeof(Uri)) return new Uri(value, UriKind.RelativeOrAbsolute);
      return NumberFromString(text, type);
    }

    static object EnumFromString(string value, Type type) {
      try {
        if (value.IndexOf(',') >= 0) {
          long combined = 0;
          foreach (var part in value.Split(',')) combined |= System.Convert.ToInt64((Enum)Enum.Parse(type, part, true), Invariant);
          return Enum.ToObject(type, combined);
        }
        return Enum.Parse(type, value, true);
      } catch (Exception error) {
        throw InvalidFormat(value, type.Name, error);
      }
    }

    // BaseNumberConverter: whole numbers also read "#" and "0x"/"&h" hexadecimal; every failure is an Exception naming
    // the trimmed text, its cause inside.
    static object NumberFromString(string text, Type type) {
      var floating = type == typeof(float) || type == typeof(double) || type == typeof(decimal);
      try {
        if (!floating) {
          if (text.Length == 0) throw new IndexOutOfRangeException("Index was outside the bounds of the array.");
          if (text[0] == '#') return Hex(text.Substring(1), type);
          if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) || text.StartsWith("&h", StringComparison.OrdinalIgnoreCase)) return Hex(text.Substring(2), type);
        }
        if (type == typeof(int)) return int.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(long)) return long.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(short)) return short.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(byte)) return byte.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(sbyte)) return sbyte.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(uint)) return uint.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(ulong)) return ulong.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(ushort)) return ushort.Parse(text, NumberStyles.Integer, Invariant);
        if (type == typeof(double)) return NetFx.ParseDouble(text, NumberStyles.Float);
        if (type == typeof(float)) return NetFx.ParseSingle(text, NumberStyles.Float);
        return NetFx.ParseDecimal(text, NumberStyles.Float);
      } catch (Exception error) {
        throw Invalid(text, type.Name, error);
      }
    }

    static object Hex(string digits, Type type) {
      if (type == typeof(int)) return System.Convert.ToInt32(digits, 16);
      if (type == typeof(long)) return System.Convert.ToInt64(digits, 16);
      if (type == typeof(short)) return System.Convert.ToInt16(digits, 16);
      if (type == typeof(byte)) return System.Convert.ToByte(digits, 16);
      if (type == typeof(sbyte)) return System.Convert.ToSByte(digits, 16);
      if (type == typeof(uint)) return System.Convert.ToUInt32(digits, 16);
      if (type == typeof(ulong)) return System.Convert.ToUInt64(digits, 16);
      return System.Convert.ToUInt16(digits, 16);
    }
  }
}
