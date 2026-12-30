import { describe, expect, it } from 'vitest';

import {
  VIDEO_JUMP_EVENT,
  dispatchVideoJump,
  formatVideoTime,
  frameImageSrc,
  isFrameImageSrc,
  makeVideoReference,
  parseFrameTimeFromSrc,
  parseVideoJumpEvent,
  parseVideoTime,
  videoReferenceFromCitationAttrs,
  videoReferenceFromFrameSrc,
} from './videoCitations';

describe('videoCitations', () => {
  it('parses frame filenames into integer seconds', () => {
    expect(parseFrameTimeFromSrc('frames/frame_01_30.jpg')).toBe(90);
    expect(parseFrameTimeFromSrc('/api/html_notes/task/t/file/frames/frame_120_05.png')).toBe(7205);
    expect(parseFrameTimeFromSrc('./frames/frame_00_00.jpg?cache=1')).toBe(0);
    expect(parseFrameTimeFromSrc('frames/frame_01_60.jpg')).toBeNull();
    expect(parseFrameTimeFromSrc('frames/frame_01_30.gif')).toBeNull();
    expect(parseFrameTimeFromSrc('images/other.jpg')).toBeNull();
    expect(parseFrameTimeFromSrc(null)).toBeNull();
    expect(isFrameImageSrc('frames/frame_00_30.webp')).toBe(false);
    expect(isFrameImageSrc('frames/frame_00_30.png')).toBe(true);
  });

  it('formats and parses clock strings and seconds', () => {
    expect(formatVideoTime(0)).toBe('00:00');
    expect(formatVideoTime(90)).toBe('01:30');
    expect(formatVideoTime(3661)).toBe('1:01:01');
    expect(parseVideoTime('01:30')).toBe(90);
    expect(parseVideoTime('1:02:03')).toBe(3723);
    expect(parseVideoTime('120')).toBe(120);
    expect(parseVideoTime(42.9)).toBe(42);
    expect(parseVideoTime('')).toBeNull();
    expect(parseVideoTime('-3')).toBeNull();
    expect(parseVideoTime('1:75')).toBeNull();
    expect(parseVideoTime(Number.NaN)).toBeNull();
    expect(parseVideoTime('86400')).toBe(86400);
    expect(parseVideoTime('86401')).toBeNull();
    expect(parseVideoTime('24:00:00')).toBe(86400);
    expect(parseVideoTime('25:00:00')).toBeNull();
  });

  it('builds references for frame images and explicit citation attributes', () => {
    expect(videoReferenceFromFrameSrc('frames/frame_02_15.jpg')).toEqual({
      fileName: '',
      time: 135,
      label: '02:15',
    });
    expect(videoReferenceFromFrameSrc('frames/frame_00_00.jpg')).toMatchObject({ time: 0 });
    expect(frameImageSrc(135)).toBe('frames/frame_02_15.jpg');

    expect(videoReferenceFromCitationAttrs({ time: '90', video: 'lecture.mp4' })).toEqual({
      fileName: 'lecture.mp4',
      time: 90,
      label: '01:30',
    });
    expect(videoReferenceFromCitationAttrs({ time: '01:05', label: 'Intro', video: '  ' })).toEqual({
      fileName: '',
      time: 65,
      label: 'Intro',
    });
    expect(videoReferenceFromCitationAttrs({ time: 'bad' })).toBeNull();
    expect(makeVideoReference(-1)).toBeNull();
    expect(makeVideoReference(86401)).toBeNull();
  });

  it('dispatches and parses the shared video-jump event', () => {
    const received: unknown[] = [];
    const listener = (event: Event) => received.push(parseVideoJumpEvent(event));
    window.addEventListener(VIDEO_JUMP_EVENT, listener);
    try {
      dispatchVideoJump({ fileName: 'lecture.mp4', time: 90, label: '01:30' });
    } finally {
      window.removeEventListener(VIDEO_JUMP_EVENT, listener);
    }
    expect(received).toEqual([{ fileName: 'lecture.mp4', time: 90, label: '01:30' }]);

    const invalid = new CustomEvent(VIDEO_JUMP_EVENT, { detail: { time: 'bad' } });
    expect(parseVideoJumpEvent(invalid)).toBeNull();
    expect(parseVideoJumpEvent(new Event('other'))).toBeNull();
  });
});
