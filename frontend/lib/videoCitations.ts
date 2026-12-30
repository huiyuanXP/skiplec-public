/**
 * Shared video reference parsing for notes, the workbench video panel and URL state.
 *
 * A video reference identifies a recording file inside the note task folder and an
 * integer second offset. Frame-image screenshots carry their time in the filename;
 * explicit citation spans carry time in data attributes. Both dispatch the same
 * `video-jump` window event.
 */

export interface VideoReference {
  /** Video file name in the task folder; empty selects the task's default video. */
  fileName: string;
  /** Integer offset in seconds from the start of the recording. */
  time: number;
  /** Display label, MM:SS by default. */
  label: string;
}

export const VIDEO_JUMP_EVENT = 'video-jump';
export const MAX_VIDEO_TIME_SECONDS = 24 * 60 * 60;

const FRAME_IMAGE_PATTERN = /(?:^|\/)frames\/frame_(\d{2,3})_(\d{2})\.(?:jpe?g|png)(?:[?#].*)?$/i;
const CLOCK_PATTERN = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/;

export function formatVideoTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Normalize a seconds number or clock string (MM:SS / H:MM:SS) to an integer second.
 * Returns null for empty, negative, non-finite or malformed input.
 */
export function parseVideoTime(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    const seconds = Math.floor(value);
    return seconds <= MAX_VIDEO_TIME_SECONDS ? seconds : null;
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_VIDEO_TIME_SECONDS ? parsed : null;
  }
  const match = CLOCK_PATTERN.exec(trimmed);
  if (!match) return null;
  const first = Number(match[1]);
  const second = Number(match[2]);
  const seconds = match[3] === undefined ? first * 60 + second : first * 3600 + second * 60 + Number(match[3]);
  return seconds <= MAX_VIDEO_TIME_SECONDS ? seconds : null;
}

/** Extract the integer second encoded in a `frames/frame_MM_SS.jpg` source. */
export function parseFrameTimeFromSrc(src: string | null | undefined): number | null {
  if (!src) return null;
  const path = src.split(/[?#]/, 1)[0];
  const match = FRAME_IMAGE_PATTERN.exec(path);
  if (!match) return null;
  const seconds = Number(match[2]);
  if (seconds >= 60) return null;
  return Number(match[1]) * 60 + seconds;
}

export function isFrameImageSrc(src: string | null | undefined): boolean {
  return parseFrameTimeFromSrc(src) !== null;
}

/** Path of the extracted frame image closest to the given second. */
export function frameImageSrc(time: number): string {
  const minute = Math.floor(Math.max(0, time) / 60);
  const second = Math.max(0, time) % 60;
  return `frames/frame_${String(minute).padStart(2, '0')}_${String(second).padStart(2, '0')}.jpg`;
}

export function makeVideoReference(
  time: number,
  options: { fileName?: string | null; label?: string | null } = {},
): VideoReference | null {
  if (!Number.isFinite(time) || time < 0) return null;
  const normalized = Math.floor(time);
  if (normalized > MAX_VIDEO_TIME_SECONDS) return null;
  const fileName = (options.fileName ?? '').trim();
  const label = (options.label ?? '').trim() || formatVideoTime(normalized);
  return { fileName, time: normalized, label };
}

export function videoReferenceFromFrameSrc(src: string | null | undefined): VideoReference | null {
  const time = parseFrameTimeFromSrc(src);
  if (time === null) return null;
  return makeVideoReference(time);
}

export function videoReferenceFromCitationAttrs(attrs: {
  time?: string | null;
  label?: string | null;
  video?: string | null;
}): VideoReference | null {
  const time = parseVideoTime(attrs.time ?? null);
  if (time === null) return null;
  const label = attrs.label?.trim() || formatVideoTime(time);
  return { fileName: (attrs.video ?? '').trim(), time, label };
}

export function dispatchVideoJump(reference: VideoReference): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<VideoReference>(VIDEO_JUMP_EVENT, { detail: reference }));
}

export function parseVideoJumpEvent(event: Event): VideoReference | null {
  const detail = (event as CustomEvent<unknown>).detail;
  if (!detail || typeof detail !== 'object') return null;
  const candidate = detail as Partial<VideoReference>;
  const time = parseVideoTime(candidate.time ?? null);
  if (time === null) return null;
  return makeVideoReference(time, { fileName: candidate.fileName, label: candidate.label });
}
