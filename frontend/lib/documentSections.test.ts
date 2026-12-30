import { describe, expect, it } from 'vitest'
import { documentSections } from './documentSections'

describe('documentSections', () => {
  it('uses top-level H2 sections in order, stripping numbering and nested markup before deduplication', () => {
    const markdown = [
      '# Lecture',
      '## 1. **[Search](https://example.org)**',
      '### Breadth first',
      '> ## Quotation',
      '~~~',
      '## Code',
      '~~~',
      '## 2.1 <em>Graph</em> *theory*',
      '## III. Search',
      '## 第四章：路径',
      '## 五、分支',
      '## 6. ML models',
      '## 2026 年总结',
    ].join('\n')
    expect(documentSections(markdown)).toEqual(['Search', 'Graph theory', '路径', '分支', 'ML models', '2026 年总结'])
  })

  it('keeps a single section beneath the document title', () => {
    expect(documentSections('# 演示笔记\n## 牛顿第二定律')).toEqual(['牛顿第二定律'])
    expect(documentSections('## Title')).toEqual([])
  })

  it('keeps Roman letters in terms and removes explicit section numbers', () => {
    const terms = ['I 型错误', 'II 型错误', 'X 轴', 'Y 轴', 'V 带']
    const titles = [...terms, 'III. Search', '1.2 方法', '第三章 结论', 'Section IV Results']
    expect(documentSections(titles.map((title) => '## ' + title).join('\n'))).toEqual([
      ...terms, 'Search', '方法', '结论', 'Results',
    ])
  })

  it('uses H3 under a single H2', () => {
    expect(documentSections('# Paper\n# Intro\n## Unit\n### (1) Entropy')).toEqual(['Entropy'])
  })

  it('skips the paper title, front and back matter, and math in an all-H1 parse', () => {
    const headings = [
      'Paper title',
      'Abstract',
      '摘要',
      'Table of Contents',
      '目录',
      '1 Introduction',
      '2 Loss $x^2$',
      '3 Cost \\(x\\)',
      'Chapter 4: Results',
      '5 References',
      '六、参考文献',
      'Acknowledgements',
      '致谢',
      'Appendix A: Details',
      '附录一',
      '作者信息',
      'Author Information',
    ]
    expect(documentSections(headings.map((title) => '# ' + title).join('\n'))).toEqual(['Introduction', 'Results'])
  })

  it('returns no questions for prose or a standalone title', () => {
    expect(documentSections('# Title\n\nParagraph')).toEqual([])
    expect(documentSections('')).toEqual([])
  })
})
