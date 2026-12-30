import type { AdminMaterialItem } from '../../services/api/adminApi'

export type PreviewType = 'pdf' | 'video' | 'image' | 'other'

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'avi', 'mkv'])
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp'])

export function getFileExt(name: string): string {
  return name.split('.').pop()?.toLowerCase() || ''
}

export function getPreviewType(name: string): PreviewType {
  const ext = getFileExt(name)
  if (ext === 'pdf') return 'pdf'
  if (VIDEO_EXTS.has(ext)) return 'video'
  if (IMAGE_EXTS.has(ext)) return 'image'
  return 'other'
}

export function getFileName(fullPath: string): string {
  return fullPath.split('/').pop() || fullPath
}

/** Check if a material is a video frame capture (not user-uploaded source) */
export function isFrameImage(material: AdminMaterialItem): boolean {
  const fileName = getFileName(material.name)
  return /^frame_\d+[_.]\d+\.jpe?g$/i.test(fileName) || material.name.includes('/frames/')
}
