import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Peaks } from '../shared/ops';
import type { Asset, Project, ProxyReason } from '../shared/types';
import { uid } from '../shared/types';
import { DIRS, jobDone, loadProject, mutate, startJob } from './store';
import { loadSettings } from './settings';
import type { Settings } from './settings';

export const FFMPEG = process.env.FFMPEG || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE || 'ffprobe';

/** Run a process and collect its output. Rejects on a non-zero exit code. */
export function run(cmd: string, args: string[], opts: { onStdout?: (s: string) => void; onStderr?: (s: string) => void; binary?: boolean } = {}): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (d: Buffer) => {
      if (opts.onStdout) opts.onStdout(d.toString());
      else out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString();
      err = (err + s).slice(-6000);
      opts.onStderr?.(s);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve({ stdout: Buffer.concat(out), stderr: err }) : reject(new Error(`${path.basename(cmd)} exited with code ${code}\n${err.slice(-1500)}`))));
  });
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus', '.wma']);
const BROWSER_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const BROWSER_CONTAINER = new Set(['.mp4', '.m4v', '.mov', '.webm']);

/** Sources at or above this height are "highres": worth a proxy even when the codec plays. */
export const HIGHRES_FROM = 1440;

/**
 * Why a source needs a preview proxy, or null when the browser can play it as it is.
 * Pure so the trigger can be tested without ffmpeg. First match wins; `highresFrom` is a parameter for tests.
 */
export function proxyReasonFor(info: {
  kind: Asset['kind'];
  codec?: string;
  ext?: string;
  pixFmt?: string;
  height?: number;
  trigger: Settings['proxy']['trigger'];
  highresFrom?: number;
}): ProxyReason | null {
  if (info.kind !== 'video') return null;
  const highresFrom = info.highresFrom ?? HIGHRES_FROM;
  if (info.trigger !== 'codec' && (info.height ?? 0) >= highresFrom) return 'resolution';
  if (info.codec && !BROWSER_VIDEO.has(info.codec)) return 'codec';
  if (info.ext && !BROWSER_CONTAINER.has(info.ext)) return 'container';
  if (/10|12/.test(info.pixFmt || '')) return 'bitdepth';
  // The old `codec` trigger also proxied anything taller than 4K; keep that so the defaults change nothing.
  if (info.trigger === 'codec' && (info.height ?? 0) > 2160) return 'resolution';
  // `always` takes every video left; nothing specific was wrong with it.
  if (info.trigger === 'always') return 'manual';
  return null;
}

const MEDIA_FORMATS = new Set(['mov', 'mp4', 'm4a', '3gp', 'matroska', 'webm', 'avi', 'asf', 'mpegts', 'mpeg', 'flv', 'mp3', 'wav', 'aac', 'ogg', 'flac', 'aiff', 'image2', 'png_pipe', 'jpeg_pipe', 'gif', 'webp_pipe', 'bmp_pipe', 'avif']);

export async function probe(file: string) {
  const { stdout } = await run(FFPROBE, ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const info = JSON.parse(stdout.toString());
  // Only real media containers. Playlist and script formats (hls, concat, sdp...) make ffmpeg open other files
  // and addresses, and ffmpeg recognises them by content, whatever the file is called or starts with.
  const format = String(info.format?.format_name || '');
  if (!format.split(',').some((f) => MEDIA_FORMATS.has(f))) throw Object.assign(new Error(`This is not a video, audio or image file (${format || 'unknown format'})`), { status: 400 });
  const v = (info.streams || []).find((s: any) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const a = (info.streams || []).find((s: any) => s.codec_type === 'audio');
  const ext = path.extname(file).toLowerCase();
  let kind: Asset['kind'] = v ? 'video' : 'audio';
  if (IMAGE_EXT.has(ext)) kind = 'image';
  else if (AUDIO_EXT.has(ext) || !v) kind = 'audio';
  if (!v && !a) throw new Error('No video or audio stream found in this file');
  let width = v?.width as number | undefined;
  let height = v?.height as number | undefined;
  const rotation = Number(v?.side_data_list?.find((s: any) => s.rotation != null)?.rotation ?? v?.tags?.rotate ?? 0);
  if (width && height && Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  let fps: number | undefined;
  if (v?.avg_frame_rate && kind === 'video') {
    const [n, d] = String(v.avg_frame_rate).split('/').map(Number);
    if (n && d) fps = Math.round((n / d) * 100) / 100;
  }
  const duration = kind === 'image' ? 0 : Number(info.format?.duration || v?.duration || a?.duration || 0);
  const codec = v?.codec_name as string | undefined;
  const pixFmt = v?.pix_fmt as string | undefined;
  // The legacy boolean, still true exactly when the default `codec` trigger would build a proxy. Callers that have
  // settings compute their own reason with proxyReasonFor(); this keeps older callers working.
  const needsProxy = proxyReasonFor({ kind, codec, ext, pixFmt, height, trigger: 'codec' }) !== null;
  // VP8/VP9 in WebM mark their transparency with the alpha_mode tag (ffprobe reports the colour planes only).
  const alpha = kind === 'video' && /^vp[89]$/.test(v.codec_name) && (String(v.tags?.alpha_mode ?? v.tags?.ALPHA_MODE ?? '') === '1' || /^yuva/.test(v.pix_fmt || ''));
  return { kind, width, height, fps, duration, hasAudio: !!a && kind !== 'image', needsProxy, alpha, codec, ext, pixFmt };
}

export const assetCache = (assetId: string) => {
  const d = path.join(DIRS.cache, assetId.replace(/[^\w-]/g, ''));
  fs.mkdirSync(d, { recursive: true });
  return d;
};

/** Register a file as an asset of the project and start building thumbnails, waveform and proxy. */
export async function importAsset(projectId: string, file: string, name?: string, origin = 'server'): Promise<Asset> {
  file = path.resolve(file);
  if (!fs.existsSync(file)) throw Object.assign(new Error(`File not found: ${file}`), { status: 400 });
  const info = await probe(file);
  const settings = loadSettings();
  const reason = settings.proxy.enabled ? proxyReasonFor({ kind: info.kind, codec: info.codec, ext: info.ext, pixFmt: info.pixFmt, height: info.height, trigger: settings.proxy.trigger }) : null;
  const asset: Asset = {
    id: uid('a_'),
    name: name || path.basename(file),
    kind: info.kind,
    path: file,
    duration: info.duration,
    width: info.width,
    height: info.height,
    fps: info.fps,
    hasAudio: info.hasAudio,
    thumbs: info.kind === 'video' ? Math.max(1, Math.min(120, Math.ceil(info.duration))) : 0,
    size: fs.statSync(file).size,
    proxyStatus: reason ? 'queued' : 'none',
    ...(reason ? { proxyReason: reason } : {}),
    ...(info.alpha ? { alpha: true } : {}),
  };
  mutate(projectId, (p) => void p.assets.push(asset), origin);
  if (asset.kind === 'video') void buildThumbs(asset).catch((e) => console.error('[thumbs]', e.message));
  if (asset.hasAudio) void getPeaks(asset).catch((e) => console.error('[peaks]', e.message));
  if (reason) void ensureProxy(projectId, asset, { height: settings.proxy.height, reason }).catch((e) => console.error('[proxy]', e.message));
  return asset;
}

export const thumbTime = (asset: Asset, i: number) => ((i + 0.5) / asset.thumbs) * asset.duration;

const thumbJobs = new Map<string, Promise<void>>();
export function buildThumbs(asset: Asset) {
  let job = thumbJobs.get(asset.id);
  if (!job) {
    job = (async () => {
      const dir = assetCache(asset.id);
      for (let i = 0; i < asset.thumbs; i++) {
        const out = path.join(dir, `thumb_${i}.jpg`);
        if (fs.existsSync(out)) continue;
        await run(FFMPEG, ['-v', 'error', '-ss', thumbTime(asset, i).toFixed(3), '-i', asset.path, '-frames:v', '1', '-vf', 'scale=-2:96', '-q:v', '6', '-y', out]).catch(() => {});
      }
    })();
    thumbJobs.set(asset.id, job);
  }
  return job;
}

const peakJobs = new Map<string, Promise<Peaks>>();
/** Waveform peaks, 50 per second, cached on disk. */
export function getPeaks(asset: Asset): Promise<Peaks> {
  let job = peakJobs.get(asset.id);
  if (!job) {
    job = (async () => {
      const out = path.join(assetCache(asset.id), 'peaks.json');
      if (fs.existsSync(out)) return JSON.parse(fs.readFileSync(out, 'utf8')) as Peaks;
      const { stdout } = await run(FFMPEG, ['-v', 'error', '-i', asset.path, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-']);
      const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 2));
      const win = 160;
      const peaks: number[] = [];
      for (let i = 0; i < samples.length; i += win) {
        let m = 0;
        for (let j = i; j < Math.min(samples.length, i + win); j++) m = Math.max(m, Math.abs(samples[j]));
        peaks.push(Math.round((m / 32768) * 1000) / 1000);
      }
      const data: Peaks = { rate: 50, peaks };
      fs.writeFileSync(out, JSON.stringify(data));
      return data;
    })();
    peakJobs.set(asset.id, job);
    job.catch(() => peakJobs.delete(asset.id));
  }
  return job;
}

let nvenc: boolean | null = null;
/** True when the NVIDIA hardware H.264 encoder actually works on this machine. */
export async function hasNvenc() {
  if (nvenc == null) {
    nvenc = await run(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-'])
      .then(() => true)
      .catch(() => false);
  }
  return nvenc;
}

/** An H.264 encoder that really works here, with the quality flags that suit it. */
export interface ProxyEncoder {
  name: 'h264_nvenc' | 'h264_videotoolbox' | 'libx264';
  /** `-c:v` plus the encoder's own quality options. */
  flags: string[];
}

/**
 * Value for scale's height: `auto` keeps the source height, a fixed setting caps it.
 * `min()` in the expression makes it never upscale: a 720p source stays 720p at every setting.
 */
export function proxyTargetHeight(sourceHeight: number | undefined, setting: Settings['proxy']['height']): number {
  const src = Math.max(0, Math.round(Number(sourceHeight) || 0));
  if (setting === 'auto') return src;
  const target = Number(setting);
  if (!Number.isFinite(target) || target <= 0) return src;
  return src > 0 ? Math.min(target, src) : target;
}

// Quality per encoder: NVENC's constant-quality mode, VideoToolbox's q:v 60 (its scale is 1-100, 60 ≈ x264 crf 23),
// and x264's veryfast/crf 23 the old builder already used. Probed once per process: an encoder listed by ffmpeg can
// still fail at run time (no NVIDIA card, no VideoToolbox session), so each one proves itself with a real tiny encode.
const ENCODERS: { name: ProxyEncoder['name']; flags: string[] }[] = [
  { name: 'h264_nvenc', flags: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '24'] },
  { name: 'h264_videotoolbox', flags: ['-c:v', 'h264_videotoolbox', '-q:v', '60'] },
  { name: 'libx264', flags: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23'] },
];
let encoderPick: Promise<ProxyEncoder> | null = null;
/** The fastest of NVENC → VideoToolbox (macOS) → libx264 that actually encodes on this machine. Cached. */
export function pickEncoder(): Promise<ProxyEncoder> {
  encoderPick ??= (async () => {
    for (const enc of ENCODERS) {
      if (enc.name === 'h264_videotoolbox' && process.platform !== 'darwin') continue;
      const works = await run(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.2', '-c:v', enc.name, '-f', 'null', '-'])
        .then(() => true)
        .catch(() => false);
      if (works) return enc;
    }
    // libx264 is compiled into every normal ffmpeg; if even its probe failed, let the real encode report why.
    return ENCODERS[ENCODERS.length - 1];
  })();
  return encoderPick;
}

export type EnsureProxyResult = { assetId: string; height: number; path: string } | { skipped: string };

/** The finished proxies of an asset, keyed by height: proxy_1080.mp4, proxy_720.mp4… (plus the old proxy.mp4). */
const PROXY_FILE = /^proxy(_\d+)?\.mp4$/;
const proxyFile = (assetId: string, height: number) => path.join(assetCache(assetId), `proxy_${height}.mp4`);

/** Builds in flight, one per asset **and resolved height**: different heights are different files. */
const proxyJobs = new Map<string, Promise<EnsureProxyResult>>();
const proxyKey = (assetId: string, height: number) => `${assetId}:${height}`;

/**
 * The newest build request per asset, and the newest delete, from one counter. A build may only write the
 * asset's proxy fields when it is still the newest request: otherwise a slower, older build would leave the
 * asset pointing at a height nobody asked for last.
 */
const proxyLatest = new Map<string, number>();
/** Highest purge sequence per asset: a build that began before the delete removes its own file. */
const proxyPurged = new Map<string, number>();
let proxySeq = 0;

/**
 * Build (or reuse) a browser-friendly H.264 copy of a video source. Identical requests (same asset, same
 * resolved height) share one ffmpeg run; a different height is a different output, so it builds alongside.
 *
 * A `reason` may be passed when the caller already knows why the source needs a proxy (import probes once);
 * otherwise the source is probed here, and a file that needs no proxy is skipped with a reason.
 */
export async function ensureProxy(
  projectId: string,
  asset: Asset,
  opts: { height?: Settings['proxy']['height']; force?: boolean; reason?: ProxyReason | null } = {},
): Promise<EnsureProxyResult> {
  const settings = loadSettings();
  // Resolve first: `auto` and a fixed height that equals the source are the same output, so they share a build.
  const height = proxyTargetHeight(asset.height, opts.height ?? settings.proxy.height);
  const key = proxyKey(asset.id, height);
  const running = proxyJobs.get(key);
  if (running) return running;
  const job = buildProxy(projectId, asset, { height, force: opts.force, reason: opts.reason, settings });
  proxyJobs.set(key, job);
  const clear = () => {
    if (proxyJobs.get(key) === job) proxyJobs.delete(key);
  };
  void job.then(clear, clear);
  return job;
}

/** Rebuild an asset's proxy from scratch, at the height the settings ask for. */
export async function rebuildProxy(projectId: string, assetId: string, opts: { height?: Settings['proxy']['height'] } = {}): Promise<EnsureProxyResult> {
  const asset = loadProject(projectId).assets.find((a) => a.id === assetId);
  if (!asset) throw Object.assign(new Error(`Asset not found: ${assetId}`), { status: 404 });
  return ensureProxy(projectId, asset, { ...opts, force: true });
}

/** Remove an asset's preview proxy files and clear its proxy fields. The source file is untouched. */
export function deleteProxy(projectId: string, assetId: string): boolean {
  const project = loadProject(projectId);
  if (!project.assets.some((a) => a.id === assetId)) throw Object.assign(new Error(`Asset not found: ${assetId}`), { status: 404 });
  // Builds already running for this asset lose ownership; each removes its own file when it finishes.
  proxyPurged.set(assetId, ++proxySeq);
  // No assetCache() here: it creates the folder, and deleting must not leave one behind.
  const dir = path.join(DIRS.cache, assetId.replace(/[^\w-]/g, ''));
  let removed = false;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  for (const name of names) {
    if (!PROXY_FILE.test(name)) continue;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      removed = true;
    } catch {}
  }
  mutate(projectId, (p: Project) => {
    const a = p.assets.find((x) => x.id === assetId);
    if (!a) return;
    delete a.proxy;
    delete a.proxyHeight;
    a.proxyStatus = 'none';
  });
  return removed;
}

async function buildProxy(
  projectId: string,
  asset: Asset,
  opts: { height: number; force?: boolean; reason?: ProxyReason | null; settings: Settings },
): Promise<EnsureProxyResult> {
  const { height, settings } = opts;
  if (asset.kind !== 'video') return { skipped: 'Only video sources get a preview proxy' };
  if (!height) return { skipped: 'The source height is unknown, so there is no proxy height to build' };
  // An existing file at the same height is the very thing a proxy is: reuse it unless someone asked for a rebuild.
  if (!opts.force && asset.proxy && asset.proxyHeight === height && fs.existsSync(asset.proxy)) return { assetId: asset.id, height, path: asset.proxy };
  let reason = opts.reason;
  if (!opts.force) {
    if (!settings.proxy.enabled) return { skipped: 'Preview proxies are turned off in the settings' };
    if (reason === undefined) reason = await reasonForFile(asset.path, settings);
    if (!reason) return { skipped: 'This source plays in a browser, so it needs no proxy' };
  }
  // Only a request that will actually write the asset's proxy fields takes ownership of them.
  const seq = ++proxySeq;
  proxyLatest.set(asset.id, seq);
  const out = proxyFile(asset.id, height);
  const job = startJob('proxy', projectId, async (update) => {
    update(0, `Preparing ${asset.name} for preview`);
    // A build started before a delete must not register anything: it removes its own file on the way out.
    const purgedSince = proxyPurged.get(asset.id) ?? 0;
    const purged = () => (proxyPurged.get(asset.id) ?? 0) > purgedSince;
    const setState = (patch: (a: Asset) => void) =>
      mutate(projectId, (p: Project) => {
        const a = p.assets.find((x) => x.id === asset.id);
        if (a) patch(a);
      });
    setState((a) => void (a.proxyStatus = 'building'));
    const enc = await pickEncoder();
    // The audio map is optional: a silent source simply has no audio stream to take. Passing -c:a anyway is
    // harmless when none is mapped, but the bitrate flags would do nothing, so they follow hasAudio.
    const audio = asset.hasAudio ? ['-c:a', 'aac', '-b:a', '160k'] : [];
    try {
      await run(
        FFMPEG,
        [
          '-v', 'error', '-progress', 'pipe:1', '-i', asset.path,
          '-map', '0:v:0', '-map', '0:a:0?',
          '-vf', `scale=-2:'min(${height},ih)'`, '-pix_fmt', 'yuv420p',
          ...enc.flags, '-g', '30',
          ...audio,
          '-movflags', '+faststart', '-y', out,
        ],
        {
          onStdout: (s) => {
            const m = /out_time_ms=(\d+)/.exec(s);
            if (m && asset.duration) update(Number(m[1]) / 1e6 / asset.duration);
          },
        },
      );
      // The proxy was deleted while this build ran: its file is gone, and nothing should be reported as ready.
      if (purged()) {
        fs.rmSync(out, { force: true });
        return { skipped: 'The proxy was removed while it was being built' };
      }
      // A newer request (another height) now owns the asset's fields, so this build only leaves its own file.
      if (proxyLatest.get(asset.id) !== seq) return { assetId: asset.id, height, path: out };
    } catch (e) {
      // Deleting the file mid-encode makes ffmpeg fail: the caller asked for a build that is no longer wanted.
      if (purged()) {
        fs.rmSync(out, { force: true });
        return { skipped: 'The proxy was removed while it was being built' };
      }
      // Only the newest request may report an error: an older, superseded build failing explains nothing.
      if (proxyLatest.get(asset.id) === seq) setState((a) => void (a.proxyStatus = 'error'));
      throw e;
    }
    setState((a) => {
      a.proxy = out;
      a.proxyHeight = height;
      a.proxyStatus = 'ready';
      // A forced rebuild of a source that plays as-is is a manual proxy; a known reason is kept or recorded.
      a.proxyReason = reason || a.proxyReason || 'manual';
    });
    return { assetId: asset.id, height, path: out };
  });
  return jobDone(job);
}

/** Why a file needs a proxy under the current trigger setting; an unreadable source is reported as "no reason". */
async function reasonForFile(file: string, settings: Settings): Promise<ProxyReason | null> {
  try {
    const info = await probe(file);
    return proxyReasonFor({ kind: info.kind, codec: info.codec, ext: info.ext, pixFmt: info.pixFmt, height: info.height, trigger: settings.proxy.trigger });
  } catch {
    return null;
  }
}

/** Extensions a stored media file may keep (they tell ffmpeg the container). Anything else is stored without one,
 *  so a file named page.html or x.svg.html can never be served back as a web page. ffprobe reads the content anyway. */
const MEDIA_EXT = new Set('mp4 m4v mov qt mkv webm avi wmv flv mts m2ts ts 3gp 3g2 mpg mpeg ogv mp3 wav m4a aac ogg oga opus flac wma aiff aif caf amr png jpg jpeg webp gif bmp heic heif tif tiff avif svg'.split(' '));
export function mediaExt(name: string) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
  return m && MEDIA_EXT.has(m[1].toLowerCase()) ? `.${m[1].toLowerCase()}` : '';
}
