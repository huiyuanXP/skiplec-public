export const PROJECT_URL = 'https://github.com/huiyuanXP/skiplec-public'

const OFFLINE_HELP = [
  '完整解压后双击 index.html，全局搜索检索全部导出的笔记与已放入的课件。建议使用 Edge 或 Chrome；移动时保留整个文件夹。',
  '输入英文或中文关键词，按 Enter。支持切换“仅课件 / 仅笔记”；英语不区分大小写，多词按连续短语匹配，例如 policy iteration。',
  '每篇页面保留双栏：左侧课件原文（PDF），右侧笔记。点击搜索结果打开对应笔记并定位；黄色表示匹配，橙色表示当前定位。↑ / ↓ 或“上一个 / 下一个”切换结果，Ctrl+K 聚焦搜索框，“清除”移除高亮，“收起结果”留出阅读空间。',
  '笔记、搜索索引和阅读依赖均已内嵌，完全离线可用，无需安装、联网或启动服务器。课件以同文件夹内的独立 PDF 保存；Copyright 模式使用占位 PDF，拖入对应原始课件后即可阅读和搜索。单篇 HTML 也支持独立搜索。',
  '在 index 卡片或笔记页拖入 PDF，首次导入时授权当前导出目录，之后自动覆盖对应文件。绿色勾选与首页预览表示已保存；拒绝授权时显示琥珀色“临时使用”，资源在本次标签页会话中可用。',
  '搜索范围是可提取的课件文字及笔记文字；图片内文字和部分图形公式请结合原页阅读。点击笔记行尾部的 p.x 胶囊可快速跳转对应课件页。',
] as const

export const OFFLINE_README = `# Skiplec 离线笔记使用说明\n\n${OFFLINE_HELP.map((text, index) => `${index + 1}. ${text}`).join('\n\n')}\n\nPowered by [Skiplec](${PROJECT_URL})\n`

export function appendOfflineHelp(container: HTMLElement): void {
  const title = document.createElement('h3')
  title.textContent = '使用说明'
  const paragraphs = OFFLINE_HELP.map((text) => {
    const paragraph = document.createElement('p')
    paragraph.textContent = text
    return paragraph
  })
  const credit = document.createElement('p')
  const link = document.createElement('a')
  link.href = PROJECT_URL
  link.textContent = 'Skiplec'
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  credit.append('Powered by ', link)
  container.append(title, ...paragraphs, credit)
}
