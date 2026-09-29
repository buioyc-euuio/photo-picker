# Opens the native Windows "Select Folder" dialog (the modern Explorer-style one, same as File Explorer)
# and prints the chosen path as Base64(UTF-8) on stdout, so Chinese paths survive any console encoding.
# Prints nothing if cancelled. server.js runs it with -Serve as a long-lived helper (see below).
param(
  [string]$Title = 'Select folder',
  [string]$OkLabel = 'Select folder',
  [string]$Initial = '',
  [switch]$CompileOnly,
  [switch]$Serve
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

# Compiling the C# below takes ~6 s, so it is compiled once into a DLL and reused afterwards.
# Bump the version in the file name whenever the C# source changes.
$dll = Join-Path $PSScriptRoot '.cache\NativeFolderPicker.v1.dll'
if (-not (Test-Path $dll)) {
  New-Item -ItemType Directory -Force (Split-Path $dll) | Out-Null
  $source = @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class NativeFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialogCoClass { }

    // IFileDialog: only the vtable prefix we use (order matters, trailing methods may be omitted).
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(uint count, IntPtr filters);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem item);
        void SetFolder(IShellItem item);
        void GetFolder(out IShellItem item);
        void GetCurrentSelection(out IShellItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
        void GetAttributes(uint mask, out uint attribs);
        void Compare(IShellItem other, uint hint, out int order);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IShellItem item);

    private const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int ERROR_CANCELLED = unchecked((int)0x800704C7);

    public static string Pick(string title, string okLabel, string initial) {
        var dlg = (IFileDialog)new FileOpenDialogCoClass();
        dlg.SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        dlg.SetTitle(title);
        dlg.SetOkButtonLabel(okLabel);
        if (!string.IsNullOrEmpty(initial) && System.IO.Directory.Exists(initial)) {
            try {
                Guid iid = typeof(IShellItem).GUID;
                IShellItem folder;
                SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out folder);
                dlg.SetFolder(folder);
            } catch { }
        }
        // An invisible topmost owner window, so the dialog appears in front of the browser.
        using (var owner = new Form { TopMost = true, ShowInTaskbar = false, Opacity = 0,
                                      FormBorderStyle = FormBorderStyle.None, Size = new System.Drawing.Size(1, 1),
                                      StartPosition = FormStartPosition.CenterScreen }) {
            owner.Show();
            owner.Activate();
            int hr = dlg.Show(owner.Handle);
            if (hr == ERROR_CANCELLED) return null;
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
            IShellItem result;
            dlg.GetResult(out result);
            string path;
            result.GetDisplayName(SIGDN_FILESYSPATH, out path);
            return path;
        }
    }
}
'@
  Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition $source `
    -OutputAssembly $dll -OutputType Library
}
Add-Type -Path $dll

if ($CompileOnly) { 'compiled'; exit 0 }
[System.Windows.Forms.Application]::EnableVisualStyles()

function To-B64([string]$s) { [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($s)) }
function From-B64([string]$s) { [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }

if ($Serve) {
  # Warm helper: PowerShell takes 3-4 s to start, so server.js keeps this process alive.
  # Protocol, one line each way: request = Base64(UTF-8 JSON {title, ok, initial});
  # response = Base64(UTF-8 path), or an empty line when cancelled, or "ERR <message>".
  [Console]::Out.WriteLine('READY')
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    try {
      $req = From-B64 $line | ConvertFrom-Json
      $path = [NativeFolderPicker]::Pick($req.title, $req.ok, $req.initial)
      if ($path) { [Console]::Out.WriteLine((To-B64 $path)) } else { [Console]::Out.WriteLine('') }
    } catch {
      [Console]::Out.WriteLine('ERR ' + (To-B64 $_.Exception.Message))
    }
  }
  exit 0
}

$path = [NativeFolderPicker]::Pick($Title, $OkLabel, $Initial)
if ($path) { To-B64 $path }
