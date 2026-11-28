// Original Paqvilo source. A System.Web for the plug-in host on modern .NET (macOS and Linux), whose shared framework has
// only a System.Web facade forwarding HttpUtility. A .NET Framework plug-in reaches HttpRuntime.Cache and
// HttpContext.Current through System.Web; the Dataverse sandbox answers them as a process outside ASP.NET does (recorded
// by a sandbox probe: the cache stores and returns values, HttpContext.Current and HttpRuntime.AppDomainAppId are null).
// Its version is above the facade's 4.0.0.0, so the host's dependency manifest binds System.Web references here; HttpUtility
// is forwarded to the .NET implementation the facade forwards to. The cache follows the documented System.Web.Caching.Cache
// contract on top of System.Runtime.Caching.MemoryCache. Other HttpRuntime and HttpContext members are not provided.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.Caching;
using System.Runtime.CompilerServices;

[assembly: AssemblyVersion("4.0.0.1")]
[assembly: AssemblyFileVersion("4.0.0.1")]
[assembly: AssemblyTitle("System.Web (Paqvilo compatibility for .NET Framework plug-ins)")]
[assembly: TypeForwardedTo(typeof(System.Web.HttpUtility))]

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
    internal readonly string[] Files;
    internal readonly string[] Keys;
    readonly DateTime created = DateTime.UtcNow;
    public CacheDependency(string filename) : this(new[] { filename }, null) { }
    public CacheDependency(string[] filenames) : this(filenames, null) { }
    public CacheDependency(string[] filenames, string[] cachekeys) : this(filenames, cachekeys, (CacheDependency)null) { }
    public CacheDependency(string[] filenames, string[] cachekeys, CacheDependency dependency) {
      var files = new List<string>(filenames ?? new string[0]);
      var keys = new List<string>(cachekeys ?? new string[0]);
      if (dependency != null) { files.AddRange(dependency.Files); keys.AddRange(dependency.Keys); }
      Files = files.FindAll(file => !string.IsNullOrEmpty(file)).ToArray();
      Keys = keys.FindAll(key => key != null).ToArray();
    }
    public bool HasChanged { get { return false; } }
    public DateTime UtcLastModified { get { return created; } }
    public void Dispose() { }
  }

  public sealed class Cache : IEnumerable {
    public static readonly DateTime NoAbsoluteExpiration = DateTime.MaxValue;
    public static readonly TimeSpan NoSlidingExpiration = TimeSpan.Zero;
    const string NewLine = "\r\n";
    readonly MemoryCache store = new MemoryCache("System.Web.Caching.Cache");

    public int Count { get { return (int)store.GetCount(); } }
    public long EffectivePrivateBytesLimit { get { return store.CacheMemoryLimit; } }
    public long EffectivePercentagePhysicalMemoryLimit { get { return store.PhysicalMemoryLimit; } }

    public object this[string key] {
      get { return Get(key); }
      set { Insert(key, value); }
    }

    public object Get(string key) {
      if (key == null) throw ArgumentNull("key");
      return store.Get(key);
    }

    public void Insert(string key, object value) { Insert(key, value, null, NoAbsoluteExpiration, NoSlidingExpiration, CacheItemPriority.Normal, null); }
    public void Insert(string key, object value, CacheDependency dependencies) { Insert(key, value, dependencies, NoAbsoluteExpiration, NoSlidingExpiration, CacheItemPriority.Normal, null); }
    public void Insert(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration) {
      Insert(key, value, dependencies, absoluteExpiration, slidingExpiration, CacheItemPriority.Normal, null);
    }
    public void Insert(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration,
      CacheItemPriority priority, CacheItemRemovedCallback onRemoveCallback) {
      Check(key, value, absoluteExpiration, slidingExpiration);
      store.Set(key, value, Policy(dependencies, absoluteExpiration, slidingExpiration, priority, onRemoveCallback, null));
    }
    public void Insert(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration,
      CacheItemUpdateCallback onUpdateCallback) {
      Check(key, value, absoluteExpiration, slidingExpiration);
      if (onUpdateCallback == null) throw ArgumentNull("onUpdateCallback");
      store.Set(key, value, Policy(dependencies, absoluteExpiration, slidingExpiration, CacheItemPriority.Normal, null, onUpdateCallback));
    }

    /// <summary>Adds the entry unless the key is present; returns the present value, or null when it was added.</summary>
    public object Add(string key, object value, CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration,
      CacheItemPriority priority, CacheItemRemovedCallback onRemoveCallback) {
      Check(key, value, absoluteExpiration, slidingExpiration);
      return store.AddOrGetExisting(key, value, Policy(dependencies, absoluteExpiration, slidingExpiration, priority, onRemoveCallback, null));
    }

    public object Remove(string key) {
      if (key == null) throw ArgumentNull("key");
      return store.Remove(key);
    }

    public IDictionaryEnumerator GetEnumerator() {
      var entries = new Hashtable();
      foreach (var entry in store) entries[entry.Key] = entry.Value;
      return entries.GetEnumerator();
    }
    IEnumerator IEnumerable.GetEnumerator() { return GetEnumerator(); }

    // ---- the .NET Framework's argument rules and texts ---------------------------------------------------------------
    static ArgumentNullException ArgumentNull(string parameter) {
      return new ArgumentNullException("Value cannot be null." + NewLine + "Parameter name: " + parameter, (Exception)null);
    }
    static void Check(string key, object value, DateTime absoluteExpiration, TimeSpan slidingExpiration) {
      if (key == null) throw ArgumentNull("key");
      if (value == null) throw ArgumentNull("value");
      if (absoluteExpiration != NoAbsoluteExpiration && slidingExpiration != NoSlidingExpiration)
        throw new ArgumentException("absoluteExpiration must be DateTime.MaxValue or slidingExpiration must be timeSpan.Zero.");
      if (slidingExpiration < TimeSpan.Zero || slidingExpiration > TimeSpan.FromDays(365))
        throw new ArgumentOutOfRangeException("slidingExpiration must be between 00:00:00 and 365.00:00:00." + NewLine + "Parameter name: slidingExpiration", (Exception)null);
    }

    CacheItemPolicy Policy(CacheDependency dependencies, DateTime absoluteExpiration, TimeSpan slidingExpiration, CacheItemPriority priority,
      CacheItemRemovedCallback onRemove, CacheItemUpdateCallback onUpdate) {
      var policy = new CacheItemPolicy();
      if (absoluteExpiration != NoAbsoluteExpiration) policy.AbsoluteExpiration = new DateTimeOffset(absoluteExpiration.ToUniversalTime());
      if (slidingExpiration != NoSlidingExpiration) policy.SlidingExpiration = slidingExpiration;
      policy.Priority = priority == CacheItemPriority.NotRemovable ? System.Runtime.Caching.CacheItemPriority.NotRemovable : System.Runtime.Caching.CacheItemPriority.Default;
      if (dependencies != null) {
        if (dependencies.Files.Length > 0) policy.ChangeMonitors.Add(new HostFileChangeMonitor(dependencies.Files));
        if (dependencies.Keys.Length > 0) policy.ChangeMonitors.Add(store.CreateCacheEntryChangeMonitor(dependencies.Keys));
      }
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
          if (value == null) return;
          arguments.UpdatedCacheItem = new CacheItem(arguments.Key, value);
          arguments.UpdatedCacheItemPolicy = Policy(dependency, absolute, sliding, CacheItemPriority.Normal, null, onUpdate);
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
