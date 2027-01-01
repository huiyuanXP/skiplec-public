import { describe, expect, it } from 'vitest'
import { detectNoteLanguage, detectQuestionLanguage } from './language.ts'

const ZH_TRANSFORMER = `# Transformer 架构

## Self-Attention

Self-Attention 让每个 token 都能看到其他 token。输入 embedding 分别乘 Query、Key、Value 三个 weight matrix，再做 Scaled Dot-Product Attention，最后经过 softmax 得到 attention weight。

## Multi-Head Attention

Multi-Head Attention 并行运行多个 attention head，把结果 concatenate 后再做一次 linear projection。Layer Normalization 和 Residual Connection 让 training 更稳定。`

const ZH_LATEX = `# 正规方程

损失函数为 $$\\mathcal{L}(\\theta)=\\frac{1}{n}\\sum_{i=1}^{n}(y_i-x_i^T\\theta)^2$$ 求导得到 $$X^TX\\theta=X^Ty$$ 解为 $$\\theta=(X^TX)^{-1}X^Ty$$ 条件是矩阵可逆。`

const ZH_TERMS = `# Linear Regression 线性回归

## Normal Equation

用 Normal Equation 可以直接求出 Linear Regression 的参数。Loss function 选 Mean Squared Error (MSE)，对 weight 求 gradient，令其为零。

## Gradient Descent

Gradient Descent 每一步沿 negative gradient 方向更新 weight，learning rate 控制 step size。Batch Gradient Descent 用整个 dataset，Stochastic Gradient Descent 每次用一个 sample。`

const ENGLISH_NOTE = `# Linear regression

Linear regression fits a straight line through the observed data. The model predicts a target value from one input feature, and the squared error measures how far each prediction misses. $y = wx + b$ is the model.

The normal equation solves for the weights in a single step by setting the derivative of the squared error to zero. Gradient descent starts from zero and repeats the update with a small learning rate. （注）Each step moves against the gradient, so the loss decreases when the rate is small enough.`

describe('detectNoteLanguage', () => {
  it('does not call a Chinese note with many English technical terms English', () => {
    const transformer = detectNoteLanguage(ZH_TRANSFORMER)
    expect(transformer).not.toBe('en')
    expect(transformer).toBeNull()
    expect(detectNoteLanguage(ZH_TERMS)).not.toBe('en')
  })

  it('classifies a Chinese note with formulas as Chinese and not English', () => {
    expect(detectNoteLanguage(ZH_LATEX)).toBe('zh')
    expect(detectNoteLanguage(ZH_LATEX)).not.toBe('en')
  })

  it('returns null for Japanese, Korean, Spanish, French, German and Indonesian prose', () => {
    const cases = [
      '線形回帰は、説明変数と目的変数の関係を直線で表し、平均二乗誤差を最小にするパラメータを求める手法です。',
      '선형 회귀는 변수 사이의 관계를 직선으로 나타내고 평균 제곱 오차를 최소화한다.',
      'La regresión lineal modela la relación entre variables mediante una recta que minimiza el error cuadrático medio.',
      'La regresion lineal modela la relacion entre variables mediante una recta que minimiza el error cuadratico medio.',
      'La régression linéaire modélise la relation entre des variables par une droite qui minimise l’erreur quadratique moyenne.',
      'La regression lineaire modelise la relation entre des variables par une droite qui minimise l erreur quadratique moyenne.',
      'Die lineare Regression beschreibt den Zusammenhang zwischen Variablen durch eine Gerade, die den mittleren quadratischen Fehler minimiert. Der Gradient zeigt die Richtung des steilsten Anstiegs.',
      'Regresi linear memodelkan hubungan antara variabel dengan garis lurus yang meminimalkan galat kuadrat rata-rata.',
    ]
    for (const content of cases) expect(detectNoteLanguage(content), content).toBeNull()
  })

  it('classifies an English prose paragraph with formulas and short Chinese annotations as English', () => {
    expect(detectNoteLanguage(ENGLISH_NOTE)).toBe('en')
  })

  it('classifies an English note with a few Chinese explanation sentences as English', () => {
    const note = `${ENGLISH_NOTE}

${ENGLISH_NOTE}

${ENGLISH_NOTE}

上一章回顾了 KNN 与 Decision Tree 两类非参数方法的局限。`
    expect(detectNoteLanguage(note)).toBe('en')
  })

  it('classifies a bilingual note whose English prose outweighs its Chinese notes as English', () => {
    const note = `${ENGLISH_NOTE}

模型选择与超参数调优必须在验证集上进行：先用训练数据拟合模型，再在验证集上比较不同超参数的效果，最后只在测试集上评估一次，以避免信息泄漏。`
    expect(detectNoteLanguage(note)).toBe('en')
  })

  it('classifies a pure Chinese paragraph as Chinese', () => {
    expect(
      detectNoteLanguage(
        '线性代数研究矩阵与向量的几何意义，线性方程组可以按行、按列和按矩阵三种方式理解。变换把向量映射到新的位置。',
      ),
    ).toBe('zh')
  })

  it('returns null for an equal Chinese-English side by side text', () => {
    expect(
      detectNoteLanguage(
        '线性代数研究矩阵与向量的几何意义。 Linear algebra studies matrices and vectors and their geometric meaning.',
      ),
    ).toBeNull()
  })
})

describe('detectQuestionLanguage', () => {
  it('classifies short and long Chinese questions, including ones with English technical terms', () => {
    const questions = [
      '为什么是 TLB？',
      '逻辑回归为什么没有闭式解，只能用梯度下降迭代求解？',
      '逻辑回归为什么用 gradient descent 而不用 normal equation？',
      'normal equation 和 gradient descent 有什么区别？',
      'logistic regression 为什么没有 closed form？',
      '什么是 cross-entropy loss？',
      '什么是 TLB？',
      'sigmoid 是什么',
      '为什么？',
      '解释一下 normal equation',
      '为什么 logistic regression 没有 closed form？',
      '为什么逻辑回归没有闭式解？',
    ]
    for (const question of questions) expect(detectQuestionLanguage(question), question).toBe('zh')
  })

  it('classifies short and long English questions', () => {
    expect(detectQuestionLanguage('Why does it iterate?')).toBe('en')
    expect(detectQuestionLanguage('How does gradient descent solve logistic regression in this lecture?')).toBe('en')
  })

  it('classifies an English question that carries a Chinese term as English', () => {
    expect(detectQuestionLanguage('What is 正规方程?')).toBe('en')
  })

  it('returns null for questions the detector cannot place, including Japanese and Korean', () => {
    const cases = [
      '???',
      'TLB',
      'TLB?',
      'これはどのように解きますか？',
      '선형 회귀는 어떻게 푸나요?',
      '¿Cómo funciona la regresión lineal?',
    ]
    for (const question of cases) expect(detectQuestionLanguage(question), question).toBeNull()
  })

  it('returns null for plain declarative prose without question or instruction words', () => {
    expect(detectQuestionLanguage('Gradient descent iterates.')).toBeNull()
  })
})
