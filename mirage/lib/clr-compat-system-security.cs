// Original Paqvilo source. System.Security for the plug-in host on macOS and Linux, whose shared framework has a facade of
// that name without ProtectedMemory. Its version is above the facade's 4.0.0.0, so the host's dependency manifest binds
// System.Security references here; the facade's types are forwarded to the same Microsoft assemblies (its Windows-only
// certificate dialogs and code access permissions are not).
using System;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Security.Cryptography.Pkcs;
using System.Security.Cryptography.Xml;

[assembly: AssemblyVersion("4.0.0.1")]
[assembly: AssemblyFileVersion("4.0.0.1")]
[assembly: AssemblyTitle("System.Security (Paqvilo compatibility for .NET Framework plug-ins)")]
[assembly: TypeForwardedTo(typeof(CryptographicAttributeObject)),
  TypeForwardedTo(typeof(CryptographicAttributeObjectCollection)),
  TypeForwardedTo(typeof(CryptographicAttributeObjectEnumerator)), TypeForwardedTo(typeof(DataProtectionScope)),
  TypeForwardedTo(typeof(ProtectedData))]
[assembly: TypeForwardedTo(typeof(AlgorithmIdentifier)), TypeForwardedTo(typeof(CmsRecipient)),
  TypeForwardedTo(typeof(CmsRecipientCollection)), TypeForwardedTo(typeof(CmsRecipientEnumerator)),
  TypeForwardedTo(typeof(CmsSigner)), TypeForwardedTo(typeof(ContentInfo)),
  TypeForwardedTo(typeof(EnvelopedCms)), TypeForwardedTo(typeof(KeyAgreeRecipientInfo)),
  TypeForwardedTo(typeof(KeyTransRecipientInfo)), TypeForwardedTo(typeof(Pkcs9AttributeObject)),
  TypeForwardedTo(typeof(Pkcs9ContentType)), TypeForwardedTo(typeof(Pkcs9DocumentDescription)),
  TypeForwardedTo(typeof(Pkcs9DocumentName)), TypeForwardedTo(typeof(Pkcs9MessageDigest)),
  TypeForwardedTo(typeof(Pkcs9SigningTime)), TypeForwardedTo(typeof(PublicKeyInfo)),
  TypeForwardedTo(typeof(RecipientInfo)), TypeForwardedTo(typeof(RecipientInfoCollection)),
  TypeForwardedTo(typeof(RecipientInfoEnumerator)), TypeForwardedTo(typeof(RecipientInfoType)),
  TypeForwardedTo(typeof(SignedCms)), TypeForwardedTo(typeof(SignerInfo)),
  TypeForwardedTo(typeof(SignerInfoCollection)), TypeForwardedTo(typeof(SignerInfoEnumerator)),
  TypeForwardedTo(typeof(SubjectIdentifier)), TypeForwardedTo(typeof(SubjectIdentifierOrKey)),
  TypeForwardedTo(typeof(SubjectIdentifierOrKeyType)), TypeForwardedTo(typeof(SubjectIdentifierType))]
[assembly: TypeForwardedTo(typeof(CipherData)), TypeForwardedTo(typeof(CipherReference)),
  TypeForwardedTo(typeof(DSAKeyValue)), TypeForwardedTo(typeof(DataObject)),
  TypeForwardedTo(typeof(DataReference)), TypeForwardedTo(typeof(EncryptedData)),
  TypeForwardedTo(typeof(EncryptedKey)), TypeForwardedTo(typeof(EncryptedReference)),
  TypeForwardedTo(typeof(EncryptedType)), TypeForwardedTo(typeof(EncryptedXml)),
  TypeForwardedTo(typeof(EncryptionMethod)), TypeForwardedTo(typeof(EncryptionProperty)),
  TypeForwardedTo(typeof(EncryptionPropertyCollection)), TypeForwardedTo(typeof(IRelDecryptor)),
  TypeForwardedTo(typeof(KeyInfo)), TypeForwardedTo(typeof(KeyInfoClause)),
  TypeForwardedTo(typeof(KeyInfoEncryptedKey)), TypeForwardedTo(typeof(KeyInfoName)),
  TypeForwardedTo(typeof(KeyInfoNode)), TypeForwardedTo(typeof(KeyInfoRetrievalMethod)),
  TypeForwardedTo(typeof(KeyInfoX509Data)), TypeForwardedTo(typeof(KeyReference)),
  TypeForwardedTo(typeof(RSAKeyValue)), TypeForwardedTo(typeof(Reference)),
  TypeForwardedTo(typeof(ReferenceList)), TypeForwardedTo(typeof(Signature)),
  TypeForwardedTo(typeof(SignedInfo)), TypeForwardedTo(typeof(SignedXml)),
  TypeForwardedTo(typeof(Transform)), TypeForwardedTo(typeof(TransformChain)),
  TypeForwardedTo(typeof(X509IssuerSerial)), TypeForwardedTo(typeof(XmlDecryptionTransform)),
  TypeForwardedTo(typeof(XmlDsigBase64Transform)), TypeForwardedTo(typeof(XmlDsigC14NTransform)),
  TypeForwardedTo(typeof(XmlDsigC14NWithCommentsTransform)),
  TypeForwardedTo(typeof(XmlDsigEnvelopedSignatureTransform)),
  TypeForwardedTo(typeof(XmlDsigExcC14NTransform)),
  TypeForwardedTo(typeof(XmlDsigExcC14NWithCommentsTransform)),
  TypeForwardedTo(typeof(XmlDsigXPathTransform)), TypeForwardedTo(typeof(XmlDsigXsltTransform)),
  TypeForwardedTo(typeof(XmlLicenseTransform))]

namespace System.Security.Cryptography {
  public enum MemoryProtectionScope { SameProcess = 0, CrossProcess = 1, SameLogon = 2 }

  /// <summary>Encrypts data in place under a key of this process, whatever the scope.</summary>
  public sealed class ProtectedMemory {
    ProtectedMemory() { }
    static readonly Aes Cipher = Aes.Create();
    static readonly byte[] Start = RandomNumberGenerator.GetBytes(16);

    public static void Protect(byte[] userData, MemoryProtectionScope scope) {
      Check(userData, "userData", scope);
      lock (Cipher) Cipher.EncryptCbc(userData, Start, PaddingMode.None).CopyTo(userData, 0);
    }
    public static void Unprotect(byte[] encryptedData, MemoryProtectionScope scope) {
      Check(encryptedData, "encryptedData", scope);
      lock (Cipher) Cipher.DecryptCbc(encryptedData, Start, PaddingMode.None).CopyTo(encryptedData, 0);
    }
    static void Check(byte[] data, string parameter, MemoryProtectionScope scope) {
      if (data == null) throw new ArgumentNullException("Value cannot be null.\r\nParameter name: " + parameter, (Exception)null);
      if (data.Length == 0 || data.Length % 16 != 0)
        throw new CryptographicException("The length of the data should be a multiple of 16 bytes.") { HResult = unchecked((int)0x80131430) };
      if (scope < MemoryProtectionScope.SameProcess || scope > MemoryProtectionScope.SameLogon) throw new ArgumentException("Illegal enum value: " + (int)scope + ".");
    }
  }
}
