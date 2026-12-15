using System.Security.Cryptography;
using System.Text;

namespace NYKOMART.Tracker.Sync.Security;

/// <summary>
/// Windows DPAPI (CurrentUser scope). Only the same Windows user can decrypt
/// stored device credentials and queued activity.
/// </summary>
public static class DpapiProtector
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("NYKOMART.Tracker.v1");

    public static string ProtectString(string plainText)
    {
        var bytes = Encoding.UTF8.GetBytes(plainText);
        var protectedBytes = ProtectedData.Protect(bytes, Entropy, DataProtectionScope.CurrentUser);
        return Convert.ToBase64String(protectedBytes);
    }

    public static string UnprotectString(string protectedBase64)
    {
        var protectedBytes = Convert.FromBase64String(protectedBase64);
        var bytes = ProtectedData.Unprotect(protectedBytes, Entropy, DataProtectionScope.CurrentUser);
        return Encoding.UTF8.GetString(bytes);
    }

    public static byte[] ProtectBytes(byte[] plainBytes) =>
        ProtectedData.Protect(plainBytes, Entropy, DataProtectionScope.CurrentUser);

    public static byte[] UnprotectBytes(byte[] protectedBytes) =>
        ProtectedData.Unprotect(protectedBytes, Entropy, DataProtectionScope.CurrentUser);
}
