import { describe, expect, it } from 'vitest'
import { blockLanguage, contentLanguage, prose } from './contentLanguage'

describe('contentLanguage', () => {
  it.each([
    ['simplified Chinese', '# 线性回归\n\n我们通过这个模型来学习数据，并对结果进行说明。', 'zh-CN'],
    ['traditional Chinese', '# 線性迴歸\n\n我們透過這個模型來學習資料，並對結果進行說明。', 'zh-TW'],
    ['a short traditional title', '學習筆記', 'zh-TW'],
    ['a short title that reads the same in both scripts', '直角三角形', 'zh-CN'],
    ['a title with one kana', '骨の構造', 'ja'],
    ['equal parts Hangul and Hanja', '한자 漢字', 'ko'],
    ['Hangul with more Hanja', '한자 漢字文化', 'ko'],
    ['Chinese quoting Hangul', '中文笔记中偶尔出现韩文“한자”，仍按中文阅读。', 'zh-CN'],
    ['a traditional history title', '臺灣歷史筆記', 'zh-TW'],
    ['a traditional history note', '這是臺灣歷史課程的筆記，記錄重要事件的時間順序。', 'zh-TW'],
    ['mixed Chinese scripts', '我們在學習笔记', 'zh-CN'],
    ['kanji shared with Japanese', '結論 筆記 課程', 'zh-CN'],
    ['Japanese', '線形回帰はデータに直線を当てはめる手法です。', 'ja'],
    ['Korean', '선형 회귀는 데이터에 직선을 맞추는 방법입니다.', 'ko'],
    ['English', 'Linear regression fits a straight line through the data.', 'en'],
    ['Chinese quoting a few kana', '日语里的の相当于中文的“的”，而ね是语气词，这一课学习假名的读音和写法。', 'zh-CN'],
    ['Chinese with many English terms', '用 Docker Compose 启动 Redis 和 PostgreSQL，再运行 migration。', 'zh-CN'],
    [
      'English quoting a Chinese term',
      'The normal equation, called 正规方程 in the lecture, solves for the weights directly without any iteration.',
      'en',
    ],
    ['Chinese around code and math', '求解方程 $X^TX\\theta=X^Ty$：\n\n```python\nimport numpy as np\n```', 'zh-CN'],
  ])('tags %s', (_, text, language) => {
    expect(contentLanguage(text)).toBe(language)
  })

  it.each([
    '線形代数の基礎',
    '量子力学入門の要点',
    '第三章の復習',
    '決定木の仕組み',
    '個人情報保護法の概要',
    '涙の歴史と文学',
    '東京大学の講義録です。',
    '細胞膜は脂質二重層で構成される。',
    '次の式を証明せよ。',
    'この定理は連続関数について成り立つ。',
    '機械学習では過学習を防ぐことが重要である。',
    'データ構造とアルゴリズム',
    '会計学の基本原則を学ぶ',
    '国際経済の動向について',
    '明治維新が社会に与えた影響',
    '生物多様性を守るための対策',
    '電磁気学の演習問題',
    '源氏物語の現代語訳',
    '微分積分学Ⅰのまとめ',
    '体の仕組みを図で説明する',
    '点と直線の距離',
    '数の体系と集合',
    '医学部の試験対策',
    '芸術と文化の関係',
    '渊田さんの発表資料',
    '足迹をたどる旅',
    '雨の音が聞こえる静かな夜だった。',
    '彼は来週まで帰らないと言った。',
    '来年の計画を立てましょう。',
    '双方向通信の仕組み',
  ])('classifies %s as ja', (text) => {
    expect(contentLanguage(text)).toBe('ja')
  })

  it.each([
    '선형대수 기초',
    '大韓民國의 歷史',
    '經濟學 원론',
    '社會 문제의 解決',
    '漢字 교육의 필요성',
    '국어 國語 수업',
    '데이터 구조와 알고리즘',
    '미분과 적분을 배운다.',
    '人工知能의 발전',
    '한국 근대사 정리',
    '세포막은 인지질로 이루어진다.',
    '이 정리는 연속 함수에 대해 성립한다.',
    '東洋哲學 입문',
    '다음 주까지 제출하세요.',
    '統計學의 基本 概念',
  ])('classifies %s as ko', (text) => {
    expect(contentLanguage(text)).toBe('ko')
  })

  it.each([
    '助词「は」读作 wa。',
    '「する」是日语里最常见的动词之一。',
    '“です”放在句尾，表示礼貌。',
    '今天学了「こんにちは」「こんばんは」「おはよう」三个问候语。',
    '「の」表示所属关系。',
    '动词变形：食べる → 食べます',
    '日语ありがとう的意思是谢谢。',
    '片假名「コンピューター」来自英语。',
    '平假名「あ」的写法',
    '大家常用「の」',
    '「の」的用法',
    '韩语「안녕하세요」用于打招呼。',
    '“사랑”是爱的意思。',
    '「ござる」是古语表达',
    '假名「ん」不能放在词首。',
    '语法：〜てもいい',
    '「いただきます」：吃饭前说',
    '第3课 どこですか',
    '「お母さん」和「母」的区别',
    '常用表达 よろしくお願いします',
    '「雨」读作「あめ」',
    '训读和音读：山（やま／サン）',
    '“감사”和“고마움”都表示感谢。',
    '「なる」和「する」的区别',
    '形容词「高い」的否定是「高くない」',
    '“は”和“が”怎么区分？',
    '歌名《さくら》',
    '「もの」可以指物品',
  ])('classifies %s as zh-CN', (text) => {
    expect(contentLanguage(text)).toBe('zh-CN')
  })

  it.each([
    ['助詞は的用法', 'ja'],
    ['例句：私は学生です。意思是我是学生。', 'ja'],
    ['夏目漱石『こころ』', 'zh-CN'],
    ['日本語で「这是中文」と書きます。', 'zh-CN'],
  ])('accepts the agreed trade-off for %s', (text, expected) => {
    expect(contentLanguage(text)).toBe(expected)
  })

  it.each([
    ['Japanese title', '日本語のノート', 'ja'],
    ['Japanese with one kana among many kanji', '日本語の基礎知識', 'ja'],
    ['Japanese anatomy heading', '人体の骨格構造と関節運動', 'ja'],
    ['Korean with a single particle', '韓國의 傳統文化', 'ko'],
    ['Korean history heading', '漢字文化圈의 國際關係史', 'ko'],
    ['a quoted greeting in a Chinese paragraph', '在日语中，「ありがとう」用来表示感谢，常见于日常对话。', 'zh-CN'],
    ['a whole quoted title with punctuation', '「骨の構造」！', 'ja'],
    ['nested quotes', '歌名「春「雨」の夜」', 'zh-CN'],
    ['an unmatched opener before a quoted example', '歌名「かな「漢字」', 'ja'],
    ['an unmatched opener', '漢字「かな', 'ja'],
    ['an unmatched closer', '漢字한글」', 'ko'],
    ['mismatched quotes', '漢字「かな』', 'ja'],
    ['kana before Hangul and traditional forms', '한글の臺灣', 'ja'],
    ['traditional prose quoting kana', '臺灣歷史筆記中使用「の」來介紹日文。'.repeat(100), 'zh-TW'],
    ['a tie with Simplified Chinese', 'かな\n这是', 'zh-CN'],
    ['a tie starting with Simplified Chinese', '这是\nかな', 'zh-CN'],
    ['ambiguous paragraphs have no vote', '直骨海角令刃每次\nの', 'ja'],
    [
      'a Chinese paragraph in a Japanese note',
      'これは日本語の段落です。直と骨と海の字形をたしかめます。\n这是中文笔记：直骨关海复起角令刃每次',
      'ja',
    ],
    ['a Japanese paragraph in a Chinese note', '这是中文\n骨の構造\n中文笔记', 'zh-CN'],
    ['a longer paragraph outweighs two short ones', '这是\n日本語の基礎知識\n中文笔记', 'ja'],
    ['HTML blocks', '<h2>这是</h2><p>日本語の基礎知識</p><div>笔记</div>', 'ja'],
    ['HTML line breaks', '这是<BR />日本語の基礎知識<br>笔记', 'ja'],
    ['inline HTML', 'これは日本語の段落です。<strong>笔记</strong>', 'zh-CN'],
  ])('recognizes %s', (_, text, expected) => {
    expect(contentLanguage(text)).toBe(expected)
  })

  it.each(['「」', '『』', '“”', '‘’', '《》', '〈〉'])('ignores quoted examples inside %s', ([open, close]) => {
    expect(contentLanguage('歌名' + open + 'さくら' + close)).toBe('zh-CN')
    expect(contentLanguage('漢字' + open + '한글' + close)).toBe('zh-CN')
    expect(contentLanguage('漢字' + open + '臺灣' + close)).toBe('zh-CN')
  })

  it.each([
    ['empty text', ''],
    ['symbols and numbers', '— 3.14 · 100% —'],
    ['formulas and code alone', '$$\\sum_{i=1}^{n} x_i$$\n\n```js\nconst total = 0\n```\n\n$y = wx + b$ `npm test`'],
  ])('leaves %s untagged', (_, text) => {
    expect(contentLanguage(text)).toBeUndefined()
  })

  it.each(['<', '[', '![', '](', '<!-- ', '```', '~~~', '$$', '\\[', '\\(', '「', '『', '“', '‘', '《', '〈'])(
    'stays fast on a long run of %s',
    (opener) => {
      const text = `中文${opener.repeat(Math.ceil(150_000 / opener.length))}`
      const start = performance.now()
      contentLanguage(text)
      expect(performance.now() - start).toBeLessThan(1000)
    },
  )

  it('strips closed spans and keeps the ones that never close', () => {
    expect(prose('a < b and [c and <> d')).toBe('a   d')
    expect(prose('a < b and [c and d')).toBe('a < b and [c and d')
    expect(prose('see [the docs](https://example.com) <br> now')).toBe('see the docs   now')
  })
})

describe('blockLanguage', () => {
  it.each([
    ['結論', undefined],
    ['Latin text', undefined],
    ['The lecture calls this 规 in a long sentence with many Latin words.', 'zh-CN'],
    ['歌名《さくら》', undefined],
    ['夏目漱石『こころ』', undefined],
    ['这是中文解释：直骨关海复起角令刃每次', 'zh-CN'],
    ['在日语中，「ありがとう」用来表示感谢，常见于日常对话。', 'zh-CN'],
    ['骨の構造', undefined],
    ['結論 `关`', undefined],
    ['直骨关海复起角令刃每次', 'zh-CN'],
    ['这是中文笔记：直骨关海复起角令刃每次', 'zh-CN'],
    ['臺灣歷史筆記', 'zh-TW'],
    ['한자 漢字', 'ko'],
  ])('overrides Japanese only for distinct prose in %s', (text, expected) => {
    expect(blockLanguage(text, 'ja')).toBe(expected)
  })
})
