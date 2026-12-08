# Hard-caps one process to a fraction of a single CPU core (Windows job object).
# Used by the load test to imitate a small hosting instance. Affects only that process.
param([Parameter(Mandatory)][int]$ProcessId, [Parameter(Mandatory)][double]$Cores)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Job {
    [StructLayout(LayoutKind.Sequential)]
    public struct CpuRate { public uint ControlFlags; public uint Rate; }
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref CpuRate info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
}
"@

# The rate is in hundredths of a percent of ALL processors.
$info = New-Object Job+CpuRate
$info.ControlFlags = 0x1 -bor 0x4  # enable, hard cap
$info.Rate = [uint32][Math]::Max(1, [Math]::Round($Cores / [Environment]::ProcessorCount * 10000))

$job = [Job]::CreateJobObject([IntPtr]::Zero, $null)
if (-not [Job]::SetInformationJobObject($job, 15, [ref]$info, 8)) { throw "could not set the CPU rate (error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
$process = Get-Process -Id $ProcessId
if (-not [Job]::AssignProcessToJobObject($job, $process.Handle)) { throw "could not assign the process (error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
"capped process $ProcessId at rate $($info.Rate)"
