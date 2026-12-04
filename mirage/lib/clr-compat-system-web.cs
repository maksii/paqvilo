// Original Paqvilo source. A System.Web for the plug-in host on modern .NET (macOS and Linux), whose shared framework has
// only a System.Web facade forwarding HttpUtility. A .NET Framework plug-in reaches HttpRuntime.Cache and
// HttpContext.Current through System.Web; the Dataverse sandbox answers them as a process outside ASP.NET does (recorded
// by a sandbox probe: the cache stores and returns values, HttpContext.Current and HttpRuntime.AppDomainAppId are null).
// Its version is above the facade's 4.0.0.0, so the host's dependency manifest binds System.Web references here. HttpUtility
// is modern .NET's except where the .NET Framework writes query strings and paths differently. The cache follows
// System.Web.Caching.Cache on top of System.Runtime.Caching.MemoryCache. Other HttpRuntime and HttpContext members are not
// provided.
extern alias Modern;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Caching;
using System.Runtime.InteropServices;
using System.Text;
using ModernUtility = Modern::System.Web.HttpUtility;

[assembly: AssemblyVersion("4.0.0.1")]
[assembly: AssemblyFileVersion("4.0.0.1")]
[assembly: AssemblyTitle("System.Web (Paqvilo compatibility for .NET Framework plug-ins)")]

namespace System.Web {
  public sealed class HttpContext {
    HttpContext() { }
    /// <summary>Null: a plug-in runs outside an ASP.NET request.</summary>
    public static HttpContext Current { get { return null; } }
  }

  public sealed class HttpRuntime {
    static readonly Caching.Cache cache = new Caching.Cache();
    public HttpRuntime() { }
    public static Caching.Cache Cache { get { return cache; } }
    /// <summary>Null: no ASP.NET application hosts the plug-in.</summary>
    public static string AppDomainAppId { get { return null; } }
  }

  [Serializable]
  public class HttpException : ExternalException {
    public HttpException() { }
    public HttpException(string message) : base(message) { }
    public HttpException(string message, int hr) : base(message, hr) { }
    public HttpException(string message, Exception innerException) : base(message, innerException) { }
    public HttpException(int httpCode, string message) : base(message) { code = httpCode; }
    public HttpException(int httpCode, string message, int hr) : base(message, hr) { code = httpCode; }
    public HttpException(int httpCode, string message, Exception innerException) : base(message, innerException) { code = httpCode; }
    readonly int code;
    /// <summary>The status code given, else the one its inner exceptions stand for.</summary>
    public int GetHttpCode() {
      for (Exception error = this; error != null; error = error.InnerException) {
        var http = error as HttpException;
        if (http != null && http.code > 0) return http.code;
        if (error is UnauthorizedAccessException) return 401;
        if (error is PathTooLongException) return 414;
      }
      return 500;
    }
  }

  public sealed class HttpUtility {
    public static string HtmlDecode(string s) { return ModernUtility.HtmlDecode(s); }
    public static void HtmlDecode(string s, TextWriter output) { ModernUtility.HtmlDecode(s, output); }
    public static string HtmlEncode(string s) { return ModernUtility.HtmlEncode(s); }
    public static string HtmlEncode(object value) { return ModernUtility.HtmlEncode(value); }
    public static void HtmlEncode(string s, TextWriter output) { ModernUtility.HtmlEncode(s, output); }
    public static string HtmlAttributeEncode(string s) { return ModernUtility.HtmlAttributeEncode(s); }
    public static void HtmlAttributeEncode(string s, TextWriter output) { ModernUtility.HtmlAttributeEncode(s, output); }
    public static string JavaScriptStringEncode(string value) { return ModernUtility.JavaScriptStringEncode(value); }
    public static string JavaScriptStringEncode(string value, bool addDoubleQuotes) { return ModernUtility.JavaScriptStringEncode(value, addDoubleQuotes); }
    public static string UrlEncode(string str) { return ModernUtility.UrlEncode(str); }
    public static string UrlEncode(string str, Encoding e) { return ModernUtility.UrlEncode(str, e); }
    public static string UrlEncode(byte[] bytes) { return ModernUtility.UrlEncode(bytes); }
    public static string UrlEncode(byte[] bytes, int offset, int count) { return ModernUtility.UrlEncode(bytes, offset, count); }
    public static byte[] UrlEncodeToBytes(string str) { return ModernUtility.UrlEncodeToBytes(str); }
    public static byte[] UrlEncodeToBytes(string str, Encoding e) { return ModernUtility.UrlEncodeToBytes(str, e); }
    public static byte[] UrlEncodeToBytes(byte[] bytes) { return ModernUtility.UrlEncodeToBytes(bytes); }
    public static byte[] UrlEncodeToBytes(byte[] bytes, int offset, int count) { return ModernUtility.UrlEncodeToBytes(bytes, offset, count); }
#pragma warning disable CS0618 // obsolete on modern .NET
    public static string UrlEncodeUnicode(string str) { return ModernUtility.UrlEncodeUnicode(str); }
    public static byte[] UrlEncodeUnicodeToBytes(string str) { return ModernUtility.UrlEncodeUnicodeToBytes(str); }
#pragma warning restore CS0618
    public static string UrlDecode(string str) { return UrlDecode(str, Encoding.UTF8); }
    public static string UrlDecode(string str, Encoding e) { return ModernUtility.UrlDecode(str, Utf8Fallback.Of(e)); }
    public static string UrlDecode(byte[] bytes, Encoding e) { return ModernUtility.UrlDecode(bytes, Utf8Fallback.Of(e)); }
    public static string UrlDecode(byte[] bytes, int offset, int count, Encoding e) { return ModernUtility.UrlDecode(bytes, offset, count, Utf8Fallback.Of(e)); }
    public static byte[] UrlDecodeToBytes(string str) { return ModernUtility.UrlDecodeToBytes(str); }
    public static byte[] UrlDecodeToBytes(string str, Encoding e) { return ModernUtility.UrlDecodeToBytes(str, e); }
    public static byte[] UrlDecodeToBytes(byte[] bytes) { return ModernUtility.UrlDecodeToBytes(bytes); }
    public static byte[] UrlDecodeToBytes(byte[] bytes, int offset, int count) { return ModernUtility.UrlDecodeToBytes(bytes, offset, count); }

    /// <summary>Escapes spaces, control and non-ASCII characters before the query, the host's included.</summary>
    public static string UrlPathEncode(string str) {
      if (string.IsNullOrEmpty(str)) return str;
      var query = str.IndexOf('?');
      var path = new StringBuilder();
      foreach (var b in Encoding.UTF8.GetBytes(query < 0 ? str : str.Remove(query)))
        if (b <= 0x20 || b >= 0x7F) path.Append('%').Append(b.ToString("x2")); else path.Append((char)b);
      return query < 0 ? path.ToString() : path.Append(str, query, str.Length - query).ToString();
    }

    public static NameValueCollection ParseQueryString(string query) { return ParseQueryString(query, Encoding.UTF8); }
    public static NameValueCollection ParseQueryString(string query, Encoding encoding) {
      if (query == null) throw Caching.Cache.ArgumentNull("query");
      if (encoding == null) throw Caching.Cache.ArgumentNull("encoding");
      return new HttpValueCollection(ModernUtility.ParseQueryString(query, Utf8Fallback.Of(encoding)));
    }
  }

  /// <summary>
  /// Invalid UTF-8 as the .NET Framework replaces it: a lead byte and a continuation byte that cannot follow it (a surrogate
  /// half, an overlong form) are one replacement, where modern .NET writes two.
  /// </summary>
  sealed class Utf8Fallback : DecoderFallback {
    readonly DecoderFallback inner;
    Utf8Fallback(DecoderFallback inner) { this.inner = inner; }
    internal static Encoding Of(Encoding encoding) {
      if (!(encoding is UTF8Encoding)) return encoding;
      var copy = (Encoding)encoding.Clone();
      copy.DecoderFallback = new Utf8Fallback(encoding.DecoderFallback);
      return copy;
    }
    public override int MaxCharCount { get { return inner.MaxCharCount; } }
    public override DecoderFallbackBuffer CreateFallbackBuffer() { return new Buffer(inner.CreateFallbackBuffer()); }

    sealed class Buffer : DecoderFallbackBuffer {
      readonly DecoderFallbackBuffer inner;
      // The position after a lone lead byte of three or four, whose next byte did not fit it.
      int afterLead = -1;
      internal Buffer(DecoderFallbackBuffer inner) { this.inner = inner; }
      public override bool Fallback(byte[] bytesUnknown, int index) {
        var lone = bytesUnknown.Length == 1;
        if (lone && index == afterLead && (bytesUnknown[0] & 0xC0) == 0x80) {
          afterLead = -1;
          return false;
        }
        afterLead = lone && bytesUnknown[0] >= 0xE0 && bytesUnknown[0] <= 0xF4 ? index + 1 : -1;
        return inner.Fallback(bytesUnknown, index);
      }
      public override char GetNextChar() { return inner.GetNextChar(); }
      public override bool MovePrevious() { return inner.MovePrevious(); }
      public override int Remaining { get { return inner.Remaining; } }
    }
  }

  /// <summary>A parsed query string, whose text escapes non-ASCII characters as %uXXXX.</summary>
  [Serializable]
  class HttpValueCollection : NameValueCollection {
    internal HttpValueCollection(NameValueCollection values) : base(StringComparer.OrdinalIgnoreCase) { Add(values); }
    public override string ToString() {
      var text = new StringBuilder();
      for (var index = 0; index < Count; index++) {
        var key = GetKey(index);
        var prefix = key == null ? "" : HttpUtility.UrlEncodeUnicode(key) + "=";
        // No separator follows an empty text: "&a=1" becomes "a=1".
        if (text.Length > 0) text.Append('&');
        text.Append(string.Join("&", (GetValues(index) ?? new string[] { null }).Select(value => prefix + HttpUtility.UrlEncodeUnicode(value))));
      }
      return text.ToString();
    }
  }
}

namespace System.Web.Caching {
  public enum CacheItemPriority { Low = 1, BelowNormal, Normal, AboveNormal, High, NotRemovable, Default = Normal }
  public enum CacheItemRemovedReason { Removed = 1, Expired, Underused, DependencyChanged }
  public enum CacheItemUpdateReason { Expired = 1, DependencyChanged }
  public delegate void CacheItemRemovedCallback(string key, object value, CacheItemRemovedReason reason);
  public delegate void CacheItemUpdateCallback(string key, CacheItemUpdateReason reason, out object expensiveObject,
    out CacheDependency dependency, out DateTime absoluteExpiration, out TimeSpan slidingExpiration);

  /// <summary>Files and cache keys an entry depends on: a change to a file or the removal of a key removes the entry.</summary>
  public class CacheDependency : IDisposable {
    readonly string[] files;
    readonly string[] keys;
    readonly List<ChangeMonitor> monitors = new List<ChangeMonitor>();
    bool used;
    // The state a dependency no cache entry used had when it was disposed.
    bool? disposed;
    public CacheDependency(string filename) : this(filename == null ? null : new[] { filename }, null) { }
    public CacheDependency(string[] filenames) : this(filenames, null) { }
    public CacheDependency(string[] filenames, string[] cachekeys) : this(filenames, cachekeys, (CacheDependency)null) { }
    public CacheDependency(string[] filenames, string[] cachekeys, CacheDependency dependency) {
      files = filenames ?? new string[0];
      keys = cachekeys ?? new string[0];
      if (files.Contains(null)) throw Cache.ArgumentNull("filenamesArg");
      if (keys.Contains(null)) throw Cache.ArgumentNull("cachekeysArg");
      foreach (var file in files) CheckFile(file);
      if (dependency != null) {
        files = files.Concat(dependency.files).ToArray();
        // A key that is not in the cache counts as changed.
        keys = keys.Concat(dependency.HasChanged ? new[] { Guid.NewGuid().ToString() } : dependency.keys).ToArray();
      }
      if (files.Length > 0) monitors.Add(new HostFileChangeMonitor(files));
      if (keys.Length > 0) monitors.Add(Cache.Store.CreateCacheEntryChangeMonitor(keys));
    }
    static void CheckFile(string file) {
      if (file.Length == 0)
        throw new HttpException("Invalid file name for file monitoring: ''. Common reasons for failure include:\r\n- The filename is not a valid Win32 file name.\r\n" +
          "- The filename is not an absolute path.\r\n- The filename contains wildcard characters.\r\n- The file specified is a directory.\r\n- Access denied.");
      if (!Path.IsPathRooted(file)) throw new ArgumentException("Absolute path information is required.");
      var folder = Path.GetDirectoryName(file);
      if (folder != null && !Directory.Exists(folder))
        throw new HttpException("Directory '" + folder + "' does not exist. Failed to start monitoring file changes.",
          Directory.Exists(Path.GetDirectoryName(folder)) ? unchecked((int)0x80070002) : unchecked((int)0x80070003));
    }
    /// <summary>The dependency's monitors for the one cache entry that may use them, or null when another entry did.</summary>
    internal List<ChangeMonitor> Use() {
      lock (monitors) {
        if (used) return null;
        used = true;
        return monitors;
      }
    }
    public bool HasChanged { get { return disposed ?? monitors.Any(monitor => monitor.HasChanged); } }
    public DateTime UtcLastModified {
      get {
        return monitors.Select(monitor => monitor is FileChangeMonitor ? ((FileChangeMonitor)monitor).LastModified : ((CacheEntryChangeMonitor)monitor).LastModified)
          .Where(time => time.Year > 1601) // a missing file
          .DefaultIfEmpty().Max().UtcDateTime;
      }
    }
    public void Dispose() {
      var own = Use();
      if (own == null) return;
      disposed = HasChanged;
      foreach (var monitor in own) monitor.Dispose();
    }
  }

  public sealed class Cache : IEnumerable {
    public static readonly DateTime NoAbsoluteExpiration = DateTime.MaxValue;
    public static readonly TimeSpan NoSlidingExpiration = TimeSpan.Zero;
    const string NewLine = "\r\n";
    /// <summary>The entries every Cache object of the process shares.</summary>
    internal static readonly MemoryCache Store = new MemoryCache("System.Web.Caching.Cache");

    public int Count { get { return Entries().Count(); } }
    public long EffectivePrivateBytesLimit { get { return Store.CacheMemoryLimit; } }
    public long EffectivePercentagePhysicalMemoryLimit { get { return Store.PhysicalMemoryLimit; } }
    // MemoryCache keeps an entry of its own beside each entry that has an update callback.
    static IEnumerable<KeyValuePair<string, object>> Entries() { return Store.Where(entry => entry.Value.GetType().DeclaringType != typeof(MemoryCache)); }

    public object this[string key] {
      get { return Get(key); }
      set { Insert(key, value); }
    }

    public object Get(string key) {
      if (key == null) throw ArgumentNull("key");
      return Store.Get(key);
    }

    public void Insert(string key, object value) { Insert(key, value, null, NoAbsoluteExpiration, NoSlidingExpiration, CacheItemPriority.Normal, null); }
    public void Insert(string key, object value, CacheDependency dependencies) { Insert(key, value, dependencies, NoAbsoluteExpiration, NoSlidingExpiration, CacheItemPriority.Normal, null); }
    public void Insert(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration) {
      Insert(key, value, dependencies, absoluteExpiration, slidingExpiration, CacheItemPriority.Normal, null);
    }
    public void Insert(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration,
      CacheItemPriority priority, CacheItemRemovedCallback onRemoveCallback) {
      Check(key, value, absoluteExpiration, slidingExpiration, priority);
      var monitors = Use(dependencies);
      Store.Set(key, value, Policy(monitors, absoluteExpiration, slidingExpiration, priority, onRemoveCallback, null));
      if (monitors == null) throw Shared();
    }
    public void Insert(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration,
      CacheItemUpdateCallback onUpdateCallback) {
      if (dependencies == null && absoluteExpiration == NoAbsoluteExpiration && slidingExpiration == NoSlidingExpiration)
        throw new ArgumentException("One of the following parameters must be specified: dependencies, absoluteExpiration, slidingExpiration.");
      if (onUpdateCallback == null) throw ArgumentNull("onUpdateCallback");
      Check(key, value, absoluteExpiration, slidingExpiration, CacheItemPriority.Normal);
      var monitors = Use(dependencies);
      if (monitors == null) throw Shared();
      Store.Set(key, value, Policy(monitors, absoluteExpiration, slidingExpiration, CacheItemPriority.Normal, null, onUpdateCallback));
    }

    /// <summary>Adds the entry unless the key is present; returns the present value, or null when it was added.</summary>
    public object Add(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration,
      CacheItemPriority priority, CacheItemRemovedCallback onRemoveCallback) {
      Check(key, value, absoluteExpiration, slidingExpiration, priority);
      var present = Store.Get(key);
      if (present != null) return present;
      var monitors = Use(dependencies);
      present = Store.AddOrGetExisting(key, value, Policy(monitors, absoluteExpiration, slidingExpiration, priority, onRemoveCallback, null));
      if (monitors == null) throw Shared();
      return present;
    }

    public object Remove(string key) {
      if (key == null) throw ArgumentNull("key");
      return Store.Remove(key);
    }

    public IDictionaryEnumerator GetEnumerator() {
      var entries = new Hashtable();
      foreach (var entry in Entries()) entries[entry.Key] = entry.Value;
      return entries.GetEnumerator();
    }
    IEnumerator IEnumerable.GetEnumerator() { return GetEnumerator(); }

    // ---- the .NET Framework's argument rules and texts ---------------------------------------------------------------
    internal static ArgumentNullException ArgumentNull(string parameter) {
      return new ArgumentNullException("Value cannot be null." + NewLine + "Parameter name: " + parameter, (Exception)null);
    }
    static ArgumentOutOfRangeException OutOfRange(string parameter) {
      return new ArgumentOutOfRangeException("Specified argument was out of the range of valid values." + NewLine + "Parameter name: " + parameter, (Exception)null);
    }
    static void Check(string key, object value, DateTime absoluteExpiration, TimeSpan slidingExpiration, CacheItemPriority priority) {
      if (key == null) throw ArgumentNull("key");
      if (value == null) throw ArgumentNull("value");
      if (slidingExpiration < TimeSpan.Zero || slidingExpiration > TimeSpan.FromDays(365)) throw OutOfRange("slidingExpiration");
      if (absoluteExpiration != NoAbsoluteExpiration && slidingExpiration != NoSlidingExpiration)
        throw new ArgumentException("absoluteExpiration must be DateTime.MaxValue or slidingExpiration must be timeSpan.Zero.");
      if (priority < CacheItemPriority.Low || priority > CacheItemPriority.NotRemovable) throw OutOfRange("priority");
    }
    static List<ChangeMonitor> Use(CacheDependency dependencies) { return dependencies == null ? new List<ChangeMonitor>() : dependencies.Use(); }
    // The .NET Framework has stored the entry, without the dependency, when it reports this.
    static InvalidOperationException Shared() {
      return new InvalidOperationException("An attempt was made to reference a CacheDependency object from more than one Cache entry.");
    }

    static CacheItemPolicy Policy(List<ChangeMonitor> monitors, DateTime absoluteExpiration, TimeSpan slidingExpiration, CacheItemPriority priority,
      CacheItemRemovedCallback onRemove, CacheItemUpdateCallback onUpdate) {
      var policy = new CacheItemPolicy();
      if (absoluteExpiration != NoAbsoluteExpiration) policy.AbsoluteExpiration = new DateTimeOffset(absoluteExpiration.ToUniversalTime());
      if (slidingExpiration != NoSlidingExpiration) policy.SlidingExpiration = slidingExpiration;
      policy.Priority = priority == CacheItemPriority.NotRemovable ? System.Runtime.Caching.CacheItemPriority.NotRemovable : System.Runtime.Caching.CacheItemPriority.Default;
      foreach (var monitor in monitors ?? new List<ChangeMonitor>()) policy.ChangeMonitors.Add(monitor);
      if (onRemove != null)
        policy.RemovedCallback = arguments => onRemove(arguments.CacheItem.Key, arguments.CacheItem.Value, Reason(arguments.RemovedReason));
      if (onUpdate != null)
        policy.UpdateCallback = arguments => {
          object value;
          CacheDependency dependency;
          DateTime absolute;
          TimeSpan sliding;
          var reason = arguments.RemovedReason == CacheEntryRemovedReason.ChangeMonitorChanged ? CacheItemUpdateReason.DependencyChanged : CacheItemUpdateReason.Expired;
          onUpdate(arguments.Key, reason, out value, out dependency, out absolute, out sliding);
          // The entry goes when the callback returns no value, or neither a dependency nor an expiration.
          if (value == null || dependency == null && absolute == NoAbsoluteExpiration && sliding == NoSlidingExpiration) return;
          var next = Use(dependency);
          if (next == null) return;
          arguments.UpdatedCacheItem = new CacheItem(arguments.Key, value);
          arguments.UpdatedCacheItemPolicy = Policy(next, absolute, sliding, CacheItemPriority.Normal, null, onUpdate);
        };
      return policy;
    }

    static CacheItemRemovedReason Reason(CacheEntryRemovedReason reason) {
      switch (reason) {
        case CacheEntryRemovedReason.Removed: return CacheItemRemovedReason.Removed;
        case CacheEntryRemovedReason.Expired: return CacheItemRemovedReason.Expired;
        case CacheEntryRemovedReason.ChangeMonitorChanged: return CacheItemRemovedReason.DependencyChanged;
        default: return CacheItemRemovedReason.Underused;
      }
    }
  }
}
