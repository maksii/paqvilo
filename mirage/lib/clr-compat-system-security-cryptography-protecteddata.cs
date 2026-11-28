// Original Paqvilo source. ProtectedData for the plug-in host on macOS and Linux, where Microsoft's
// System.Security.Cryptography.ProtectedData package only throws PlatformNotSupportedException: the Dataverse sandbox
// (Windows) protects and unprotects data with DPAPI (recorded by a sandbox probe). This assembly replaces the package's
// beside the host, under its name and version, so the .NET Framework System.Security forward and ConfigurationManager bind
// here. Data is encrypted with AES-256-CBC and authenticated with HMAC-SHA256 (encrypt-then-MAC, entropy included) under a
// random key kept per user and scope in the temporary folder, readable only by its owner. The ciphertext is Paqvilo's own
// format, not DPAPI's: data protected online cannot be read locally, or the reverse, as DPAPI data cannot leave its machine.
using System;
using System.IO;
using System.Reflection;

[assembly: AssemblyVersion("10.0.0.0")]
[assembly: AssemblyFileVersion("10.0.0.0")]
[assembly: AssemblyTitle("System.Security.Cryptography.ProtectedData (Paqvilo compatibility for .NET Framework plug-ins)")]

namespace System.Security.Cryptography {
  public enum DataProtectionScope { CurrentUser = 0, LocalMachine = 1 }

  public static class ProtectedData {
    const string NewLine = "\r\n";
    static readonly byte[] Magic = { (byte)'P', (byte)'Q', (byte)'D', (byte)'P', 1 };
    static readonly object Gate = new object();

    public static byte[] Protect(byte[] userData, byte[] optionalEntropy, DataProtectionScope scope) {
      if (userData == null) throw ArgumentNull("userData");
      var key = Key(scope);
      using (var aes = Aes.Create()) {
        aes.Key = Slice(key, 0, 32);
        aes.GenerateIV();
        var cipher = aes.EncryptCbc(userData, aes.IV);
        var body = Concat(Magic, new[] { (byte)scope }, aes.IV, cipher);
        return Concat(body, Mac(key, body, optionalEntropy));
      }
    }

    public static byte[] Unprotect(byte[] encryptedData, byte[] optionalEntropy, DataProtectionScope scope) {
      if (encryptedData == null) throw ArgumentNull("encryptedData");
      var header = Magic.Length + 1 + 16;
      if (encryptedData.Length < header + 16 + 32 || !StartsWithMagic(encryptedData) || encryptedData[Magic.Length] != (byte)scope)
        throw new CryptographicException("The data is invalid.");
      var key = Key(scope);
      var body = Slice(encryptedData, 0, encryptedData.Length - 32);
      if (!CryptographicOperations.FixedTimeEquals(Mac(key, body, optionalEntropy), Slice(encryptedData, encryptedData.Length - 32, 32)))
        throw new CryptographicException("The data is invalid.");
      using (var aes = Aes.Create()) {
        aes.Key = Slice(key, 0, 32);
        return aes.DecryptCbc(Slice(body, header, body.Length - header), Slice(body, Magic.Length + 1, 16));
      }
    }

    static ArgumentNullException ArgumentNull(string parameter) {
      return new ArgumentNullException("Value cannot be null." + NewLine + "Parameter name: " + parameter, (Exception)null);
    }

    static bool StartsWithMagic(byte[] data) {
      for (var index = 0; index < Magic.Length; index++) if (data[index] != Magic[index]) return false;
      return true;
    }

    static byte[] Mac(byte[] key, byte[] body, byte[] entropy) {
      using (var mac = new HMACSHA256(Slice(key, 32, 32)))
        return mac.ComputeHash(Concat(body, entropy ?? new byte[0], BitConverter.GetBytes(entropy == null ? -1 : entropy.Length)));
    }

    // 64 random bytes per user and scope (encryption key, then MAC key), created once with owner-only access.
    static byte[] Key(DataProtectionScope scope) {
      var name = "paqvilo-protecteddata-" + (scope == DataProtectionScope.LocalMachine ? "machine" : Environment.UserName) + ".key";
      var file = Path.Combine(Path.GetTempPath(), name);
      lock (Gate) {
        try {
          var existing = File.ReadAllBytes(file);
          if (existing.Length == 64) return existing;
        } catch (FileNotFoundException) {
        }
        var key = RandomNumberGenerator.GetBytes(64);
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        try {
          using (var stream = new FileStream(file, options)) stream.Write(key, 0, key.Length);
          return key;
        } catch (IOException) {
          // Another host created it first.
          return File.ReadAllBytes(file);
        }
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
