import { Video } from 'lucide-react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { VideoPanel } from '../../components/VideoPanel/VideoPanel'
import { PlaceholderPanel } from '../../components/Workbench/PlaceholderPanel'

export default function VideoPanelSlot(props: PropsRuntime<'workbench.panel'>) {
  const { t, video } = props
  return video.video && video.url ? (
    <VideoPanel
      key={video.url}
      video={video.video}
      videoUrl={video.url}
      jumpRequest={video.jumpRequest}
      onJumpConsumed={video.onJumpConsumed}
      onTimeChange={video.onTimeChange}
    />
  ) : (
    <PlaceholderPanel icon={Video} title={t('Video player')} description={t('No video available')} />
  )
}
