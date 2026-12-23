// macOS media helper, run by server.js as: osascript -l JavaScript mac-media.js
// The scripting bridge never frees decoded images, so server.js replaces each helper after a set number of pixels.
// Stays running and makes previews with Apple's ImageIO / AVFoundation, which is far faster than starting
// sips or qlmanage once per file. One JSON request per line on stdin: { src, out, size, video, quality };
// one line back on stdout: "OK", "OK <seconds>" for video, or "ERR <reason>".
ObjC.import('Foundation');
ObjC.import('ImageIO');
ObjC.import('CoreGraphics');
ObjC.import('AVFoundation');
ObjC.import('CoreMedia');

// ObjC.import does not expose these two classes on every macOS version, so look them up by name.
const Asset = $.NSClassFromString('AVURLAsset');
const Generator = $.NSClassFromString('AVAssetImageGenerator');
const url = (p) => $.NSURL.fileURLWithPath(p);

function photo(job) {
  const src = $.CGImageSourceCreateWithURL(url(job.src), $());
  // Transform applies the EXIF rotation; ImageIO decodes a JPEG at reduced size, so large photos stay cheap.
  return $.CGImageSourceCreateThumbnailAtIndex(src, 0, $({
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: job.size,
  }));
}

function video(job, info) {
  const asset = Asset.URLAssetWithURLOptions(url(job.src), $());
  info.seconds = Number(asset.duration.value) / Number(asset.duration.timescale);
  const gen = Generator.assetImageGeneratorWithAsset(asset);
  gen.appliesPreferredTrackTransform = true;
  gen.maximumSize = $.CGSizeMake(job.size, job.size);
  return gen.copyCGImageAtTimeActualTimeError(
    { value: Math.round(Math.min(0.5, info.seconds / 2 || 0) * 600), timescale: 600, flags: 1, epoch: 0 }, null, null);
}

function handle(line) {
  const job = JSON.parse(line);
  const info = {};
  const image = job.video ? video(job, info) : photo(job);
  const dest = $.CGImageDestinationCreateWithURL(url(job.out), $('public.jpeg'), 1, $());
  $.CGImageDestinationAddImage(dest, image, $({ kCGImageDestinationLossyCompressionQuality: job.quality || 0.7 }));
  if (!$.CGImageDestinationFinalize(dest)) throw new Error('cannot read this file');
  return job.video && info.seconds ? `OK ${info.seconds.toFixed(1)}` : 'OK';
}

function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  let buf = '';
  for (;;) {
    const data = input.availableData;
    if (!Number(data.length)) return; // server closed the pipe (length arrives as a string)
    // The server sends ASCII-only JSON, so a chunk never splits a character.
    buf += $.NSString.alloc.initWithDataEncoding(data, 4).js;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let reply;
      try { reply = handle(line); } catch (e) { reply = `ERR ${String(e.message || e).replace(/\s+/g, ' ')}`; }
      output.writeData($(reply + '\n').dataUsingEncoding(4));
    }
  }
}
