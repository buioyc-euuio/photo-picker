// macOS video cutter, run by server.js as: osascript -l JavaScript mac-cut.js <command> ...
//   make <video> <list file> '[[start, end], ...]'   writes a small QuickTime movie that only lists the pieces to keep
//                                                    (it points at the original and copies nothing); prints { seconds }
//   info <video>                                     prints { seconds, video }: length and number of video tracks
// server.js then lets Apple's avconvert turn the list into a real video. Copying the pieces without
// re-encoding would be quicker, but browsers then show a few frames of what was cut out at each join.
ObjC.import('Foundation');
ObjC.import('AVFoundation');
ObjC.import('CoreMedia');
const Asset = $.NSClassFromString('AVURLAsset');
const Movie = $.NSClassFromString('AVMutableMovie');
const url = (p) => $.NSURL.fileURLWithPath(p);
const time = (s) => ({ value: Math.round(s * 600), timescale: 600, flags: 1, epoch: 0 });
const seconds = (t) => Number(t.value) / Number(t.timescale) || 0;
const open = (p) => Asset.URLAssetWithURLOptions(url(p), $({ AVURLAssetPreferPreciseDurationAndTimingKey: true }));

function make(src, out, keep) {
  const asset = open(src), total = seconds(asset.duration), err = Ref();
  if (!Number(asset.tracksWithMediaType('vide').count)) throw new Error('UNREADABLE');
  const movie = Movie.movieWithSettingsFromMovieOptionsError($(), $(), err);
  let at = 0;
  for (const [a, end] of keep) {
    const b = Math.min(end, total);
    if (b - a < 0.03) continue;
    if (!movie.insertTimeRangeOfAssetAtTimeCopySampleDataError({ start: time(a), duration: time(b - a) }, asset, time(at), false, err)) throw new Error('UNREADABLE');
    at += b - a;
  }
  if (!at) throw new Error('EMPTY');
  movie.metadata = asset.metadata; // date, place and camera
  if (!movie.writeMovieHeaderToURLFileTypeOptionsError(url(out), 'com.apple.quicktime-movie', 0, err)) throw new Error('UNREADABLE');
  return { seconds: at };
}
function info(file) {
  const asset = open(file);
  return { seconds: seconds(asset.duration), video: Number(asset.tracksWithMediaType('vide').count) };
}
function run([command, file, out, keep]) {
  return JSON.stringify(command === 'make' ? make(file, out, JSON.parse(keep)) : info(file));
}
