# Windows media helper, the counterpart of mac-media.js. ASCII only (see win-helper.ps1).
# Stays running and makes previews with Windows' own codecs (WIC) and video thumbnails (Shell).
# One ASCII JSON request per line on stdin: { src, out, size, video, quality }; one line back: "OK" or "ERR <reason>".
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, WindowsBase
Add-Type -ReferencedAssemblies PresentationCore, WindowsBase, System.Xaml -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;

public static class Media {
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx, cy; }
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr bitmap); }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr ctx, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory item);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

  static void Save(BitmapSource image, string path, int quality) {
    var enc = new JpegBitmapEncoder { QualityLevel = quality };
    enc.Frames.Add(BitmapFrame.Create(image));
    using (var f = File.Create(path)) enc.Save(f);
  }

  public static void Photo(string src, string path, int size, int quality) {
    using (var s = new FileStream(src, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
      var head = BitmapFrame.Create(s, BitmapCreateOptions.DelayCreation | BitmapCreateOptions.IgnoreColorProfile, BitmapCacheOption.None);
      int w = head.PixelWidth, h = head.PixelHeight, angle = 0;
      try {
        var meta = head.Metadata as BitmapMetadata;
        var o = meta == null ? null : meta.GetQuery("System.Photo.Orientation");
        if (o != null) { int n = Convert.ToInt32(o); angle = n == 3 ? 180 : n == 6 ? 90 : n == 8 ? 270 : 0; }
      } catch (Exception) { } // formats without orientation
      s.Position = 0;
      var img = new BitmapImage();
      img.BeginInit();
      img.CacheOption = BitmapCacheOption.OnLoad;
      img.CreateOptions = BitmapCreateOptions.IgnoreColorProfile;
      if (Math.Max(w, h) > size) { if (w >= h) img.DecodePixelWidth = size; else img.DecodePixelHeight = size; } // JPEG decodes at reduced size
      img.StreamSource = s;
      img.EndInit();
      BitmapSource result = img;
      if (angle != 0) result = new TransformedBitmap(img, new RotateTransform(angle));
      Save(result, path, quality);
    }
  }

  public static void Video(string src, string path, int size, int quality) {
    var iid = typeof(IShellItemImageFactory).GUID;
    IShellItemImageFactory item;
    SHCreateItemFromParsingName(src, IntPtr.Zero, ref iid, out item);
    IntPtr h;
    int hr = item.GetImage(new SIZE { cx = size, cy = size }, 8, out h); // 8 = real thumbnail only, never a file icon
    Marshal.ReleaseComObject(item);
    if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    try { Save(Imaging.CreateBitmapSourceFromHBitmap(h, IntPtr.Zero, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions()), path, quality); }
    finally { DeleteObject(h); }
  }
}
'@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $j = $line | ConvertFrom-Json
    $q = 70; if ($j.quality) { $q = [int]([double]$j.quality * 100) }
    if ($j.video) { [Media]::Video($j.src, $j.out, $j.size, $q) } else { [Media]::Photo($j.src, $j.out, $j.size, $q) }
    [Console]::Out.WriteLine('OK')
  } catch { [Console]::Out.WriteLine('ERR ' + ($_.Exception.Message -replace '\s+', ' ')) }
}
