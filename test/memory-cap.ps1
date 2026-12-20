# The Windows side of the memory cap on the test command (task G.20). Called only by
# test/memory-cap.ts.
#
#   -ProcessId <id> -LimitBytes <n>   Puts that process in a Job Object, named after it, that
#                                     limits the memory each process in it may commit. Every
#                                     process it starts afterwards is in the job too. Prints
#                                     "capped".
#   -Query -ProcessId <id>            Prints the limit, in bytes, of the job named after that
#                                     process, if this helper itself runs inside it; else 0.
#                                     The helper is a child of whoever asked, so it reports
#                                     what the asker's own children get.
#
# The job is asked for by name because Windows otherwise reports only the innermost job a
# process is in, and Node puts each child it starts in a job of its own.
# The job lasts for as long as a process is in it. Nothing is ended here, by id or by name.
param([int]$ProcessId = 0, [long]$LimitBytes = 0, [switch]$Query)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class ExecWardMemoryCap {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref EXTENDED info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, ref EXTENDED info, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DuplicateHandle(IntPtr fromProcess, IntPtr handle, IntPtr toProcess, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  [StructLayout(LayoutKind.Sequential)]
  struct BASIC {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct EXTENDED {
    public BASIC Basic; public IO Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }

  const int ExtendedLimitInformation = 9;
  const uint LimitProcessMemory = 0x100;
  const uint JobQuery = 0x0004;
  const uint SameAccess = 0x2;
  // To put a process in a job, to ask whether it is in one, and to leave it a handle.
  const uint SetQuotaTerminateQueryAndDuplicate = 0x1141;

  static string NameFor(int processId) { return "Local\\execward-test-memory-cap-" + processId; }

  public static void Apply(int processId, ulong bytes) {
    IntPtr job = CreateJobObject(IntPtr.Zero, NameFor(processId));
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    EXTENDED info = new EXTENDED();
    info.Basic.LimitFlags = LimitProcessMemory;
    info.ProcessMemoryLimit = new UIntPtr(bytes);
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(EXTENDED)))) throw new Win32Exception(Marshal.GetLastWin32Error());
    IntPtr process = OpenProcess(SetQuotaTerminateQueryAndDuplicate, false, processId);
    if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    bool already;
    if (!IsProcessInJob(process, job, out already)) throw new Win32Exception(Marshal.GetLastWin32Error());
    // Capped before, by an earlier call for the same process: the limit was set again above, and that is all.
    if (already) return;
    if (!AssignProcessToJobObject(job, process)) throw new Win32Exception(Marshal.GetLastWin32Error());
    // A job keeps its limit while a process is in it, but it keeps its NAME only while a handle
    // to it is open, and this helper is about to end. So the capped process is left a handle of
    // its own, which it never uses: the job can then be asked for by name for as long as that
    // process lives, and no longer.
    IntPtr kept;
    if (!DuplicateHandle(GetCurrentProcess(), job, process, out kept, 0, false, SameAccess)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  public static ulong InForce(int processId) {
    IntPtr job = OpenJobObject(JobQuery, false, NameFor(processId));
    if (job == IntPtr.Zero) return 0;
    bool inside;
    if (!IsProcessInJob(GetCurrentProcess(), job, out inside)) throw new Win32Exception(Marshal.GetLastWin32Error());
    if (!inside) return 0;
    EXTENDED info = new EXTENDED();
    if (!QueryInformationJobObject(job, ExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(EXTENDED)), IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return (info.Basic.LimitFlags & LimitProcessMemory) != 0 ? info.ProcessMemoryLimit.ToUInt64() : 0;
  }
}
"@

if ($ProcessId -le 0) { throw "give -ProcessId" }
if ($Query) {
  [ExecWardMemoryCap]::InForce($ProcessId)
} else {
  if ($LimitBytes -le 0) { throw "give -LimitBytes, or -Query" }
  [ExecWardMemoryCap]::Apply($ProcessId, [uint64]$LimitBytes)
  "capped"
}
