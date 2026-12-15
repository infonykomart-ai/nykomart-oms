using System.Runtime.InteropServices;
using NYKOMART.Tracker.Core.Interfaces;

namespace NYKOMART.Tracker.Windows.IdleDetection;

/// <summary>Uses GetLastInputInfo — the standard Windows idle-time source.</summary>
public sealed class IdleDetector : IIdleDetector
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LastInputInfo
    {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetLastInputInfo(ref LastInputInfo plii);

    [DllImport("kernel32.dll")]
    private static extern uint GetTickCount();

    public TimeSpan GetIdleTime()
    {
        try
        {
            var info = new LastInputInfo { cbSize = (uint)Marshal.SizeOf<LastInputInfo>() };
            if (!GetLastInputInfo(ref info)) return TimeSpan.Zero;
            // Unsigned subtraction handles the 49.7-day GetTickCount wrap-around.
            var idleMs = unchecked(GetTickCount() - info.dwTime);
            return TimeSpan.FromMilliseconds(idleMs);
        }
        catch
        {
            return TimeSpan.Zero;
        }
    }
}
