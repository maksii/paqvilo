// Original Paqvilo source. ProtectedData for the plug-in host on macOS and Linux, where Microsoft's
// System.Security.Cryptography.ProtectedData package only throws PlatformNotSupportedException: the Dataverse sandbox
// (Windows) protects and unprotects data with DPAPI (recorded by a sandbox probe). This assembly replaces the package's
// beside the host, under its name and version, so the .NET Framework System.Security forward and ConfigurationManager bind
// here. Data is encrypted with AES-256-CBC and authenticated with HMAC-SHA256 (encrypt-then-MAC, entropy included) under a
// random key kept in a private folder of the user. The ciphertext is Paqvilo's own format, not DPAPI's: data protected online
// cannot be read locally, or the reverse, as DPAPI data cannot leave its machine. Errors and their codes are DPAPI's.
using System;
using System.Formats.Tar;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

[assembly: AssemblyVersion("10.0.0.0")]
[assembly: AssemblyFileVersion("10.0.0.0")]
[assembly: AssemblyTitle("System.Security.Cryptography.ProtectedData (Paqvilo compatibility for .NET Framework plug-ins)")]

namespace System.Security.Cryptography {
  public enum DataProtectionScope { CurrentUser = 0, LocalMachine = 1 }

  public static class ProtectedData {
    const string NewLine = "\r\n";
    // DPAPI reports a blob shorter than this as a wrong parameter.
    const int ShortestBlob = 52;
    const int KeyLength = 64;
    static readonly byte[] Magic = { (byte)'P', (byte)'Q', (byte)'D', (byte)'P', 2 };
    static readonly int Header = Magic.Length + 16 + 16 + 4;
    static readonly object Gate = new object();

    /// <summary>A blob: magic, key id (16 bytes), IV (16), cipher length (4), cipher, MAC (32). The scope is not part of it.</summary>
    public static byte[] Protect(byte[] userData, byte[] optionalEntropy, DataProtectionScope scope) {
      if (userData == null) throw ArgumentNull("userData");
      var key = Key();
      using (var aes = Aes.Create()) {
        aes.Key = Slice(key, 0, 32);
        aes.GenerateIV();
        var cipher = aes.EncryptCbc(userData, aes.IV);
        var body = Concat(Magic, KeyId(key), aes.IV, BitConverter.GetBytes(cipher.Length), cipher);
        return Concat(body, Mac(key, body, optionalEntropy));
      }
    }

    /// <summary>The protected data. Bytes after the blob are ignored.</summary>
    public static byte[] Unprotect(byte[] encryptedData, byte[] optionalEntropy, DataProtectionScope scope) {
      if (encryptedData == null) throw ArgumentNull("encryptedData");
      if (encryptedData.Length < ShortestBlob) throw Error("The parameter is incorrect.", 0x80070057);
      if (encryptedData.Length < Header || !Slice(encryptedData, 0, Magic.Length).AsSpan().SequenceEqual(Magic)) throw Invalid();
      var length = BitConverter.ToInt32(encryptedData, Header - 4);
      if (length < 0 || length > encryptedData.Length - Header - 32) throw Invalid();
      var key = Key();
      if (!Slice(encryptedData, Magic.Length, 16).AsSpan().SequenceEqual(KeyId(key))) throw Error("Key not valid for use in specified state.", 0x8009000B);
      var body = Slice(encryptedData, 0, Header + length);
      if (!CryptographicOperations.FixedTimeEquals(Mac(key, body, optionalEntropy), Slice(encryptedData, body.Length, 32))) throw Invalid();
      using (var aes = Aes.Create()) {
        aes.Key = Slice(key, 0, 32);
        return aes.DecryptCbc(Slice(body, Header, length), Slice(body, Magic.Length + 16, 16));
      }
    }

    static CryptographicException Error(string message, uint code) { return new CryptographicException(message + NewLine) { HResult = unchecked((int)code) }; }
    static CryptographicException Invalid() { return Error("The data is invalid.", 0x8007000D); }
    static ArgumentNullException ArgumentNull(string parameter) {
      return new ArgumentNullException("Value cannot be null." + NewLine + "Parameter name: " + parameter, (Exception)null);
    }

    // No entropy and an empty one are the same.
    static byte[] Mac(byte[] key, byte[] body, byte[] entropy) { return HMACSHA256.HashData(Slice(key, 32, 32), Concat(body, entropy ?? new byte[0])); }
    static byte[] KeyId(byte[] key) { return Slice(Mac(key, Magic, null), 0, 16); }

    // The user's key: 64 random bytes (encryption key, then MAC key) in a folder only the user can open. The folder appears
    // under its final name with the complete key in it, so of hosts that start together one wins and all read its key.
    static byte[] Key() {
      var parent = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.DoNotVerify), "paqvilo");
      var folder = Path.Combine(parent, "protecteddata");
      lock (Gate) {
        try {
          if (!Directory.Exists(folder)) Create(parent, folder);
          RemoveDrafts(parent);
          if (!OperatingSystem.IsWindows()) Check(folder, TarEntryType.Directory);
          var file = Path.Combine(folder, "key");
          var key = OperatingSystem.IsWindows() ? File.ReadAllBytes(file) : Check(file, TarEntryType.RegularFile);
          if (key.Length != KeyLength) throw new IOException(file + " is not a complete key.");
          return key;
        } catch (Exception error) when (error is IOException || error is UnauthorizedAccessException) {
          throw new CryptographicException("ProtectedData cannot use its key folder " + folder + ": " + error.Message + " Remove the folder to create a new key.", error);
        }
      }
    }

    static void Create(string parent, string folder) {
      var draft = Path.Combine(parent, "protecteddata-" + Guid.NewGuid().ToString("N"));
      if (OperatingSystem.IsWindows()) Directory.CreateDirectory(draft);
      else Directory.CreateDirectory(draft, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
      try {
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using (var stream = new FileStream(Path.Combine(draft, "key"), options)) {
          stream.Write(RandomNumberGenerator.GetBytes(KeyLength));
          stream.Flush(true);
        }
        Directory.Move(draft, folder);
      } catch (IOException) when (Directory.Exists(folder)) {
        // Another host created it first; a folder never replaces one that has a key.
      } finally {
        if (Directory.Exists(draft)) Directory.Delete(draft, true);
      }
    }

    // The drafts of hosts that were killed while they created the key. One that a running host could still be writing, so
    // any from the last hour, is kept; it is not needed either, now that the key exists.
    static void RemoveDrafts(string parent) {
      if (draftsRemoved) return;
      draftsRemoved = true;
      try {
        foreach (var draft in Directory.GetDirectories(parent, "protecteddata-" + new string('?', 32)))
          if (Directory.GetLastWriteTimeUtc(draft) < DateTime.UtcNow.AddHours(-1)) Directory.Delete(draft, true);
      } catch (Exception error) when (error is IOException || error is UnauthorizedAccessException) {
        // Another host removes it, or a later one does.
      }
    }
    static bool draftsRemoved;

    [DllImport("libc")]
    static extern uint geteuid();

    // The content of a private file (or folder: none) of this user. Its archive entry has the type and the owner; a link is
    // an entry of its own type.
    static byte[] Check(string path, TarEntryType type) {
      var archive = new MemoryStream();
      using (var writer = new TarWriter(archive, TarEntryFormat.Pax, true)) writer.WriteEntry(path, "entry");
      archive.Position = 0;
      using (var reader = new TarReader(archive)) {
        var entry = reader.GetNextEntry();
        const UnixFileMode others = UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherWrite | UnixFileMode.OtherExecute;
        if (entry.EntryType != type || (uint)entry.Uid != geteuid() || (entry.Mode & others) != 0)
          throw new IOException(path + " is not a private " + (type == TarEntryType.Directory ? "folder" : "file") + " of this user.");
        var content = new MemoryStream();
        if (entry.DataStream != null) entry.DataStream.CopyTo(content);
        return content.ToArray();
      }
    }

    static byte[] Slice(byte[] source, int offset, int count) {
      var result = new byte[count];
      Buffer.BlockCopy(source, offset, result, 0, count);
      return result;
    }

    static byte[] Concat(params byte[][] parts) {
      var length = 0;
      foreach (var part in parts) length += part.Length;
      var result = new byte[length];
      var at = 0;
      foreach (var part in parts) { Buffer.BlockCopy(part, 0, result, at, part.Length); at += part.Length; }
      return result;
    }
  }
}
