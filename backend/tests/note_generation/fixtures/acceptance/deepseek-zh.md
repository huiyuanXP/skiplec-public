# 多臂老虎机·探索利用权衡·UCB·Thompson采样

## 多臂老虎机：探索与利用、UCB1、Thompson sampling 与遗憾下界

本节把序贯决策放在“奖励未知、只能通过交互学习”的设定下，建立遗憾这一核心度量，并依次比较 epsilon-greedy、UCB1 与 Thompson sampling 三类算法及其理论极限与工程扩展。

### 形式化定义与累积遗憾

多臂老虎机（multi-armed bandit）有 $K$ 个臂。在每一步 $t=1,\ldots,T$，学习者选择一个臂 $a_t\in\{1,\ldots,K\}$，并观测随机奖励 $X_t$，该奖励独立抽自该臂的未知分布 $P_{a_t}$，支撑集为 $[0,1]$。记 $\mu_i=E[X\mid \text{arm } i]$ 为臂 $i$ 的未知均值，$\mu^*=\max_i \mu_i$。

策略 $\pi$ 把动作与奖励的历史映射为臂上的分布。目标是最小化累积遗憾（cumulative regret）：

$$R_T = T\cdot\mu^* - E\left[\sum_{t=1}^{T} X_{a_t}\right] = \sum_{i=1}^{K}\Delta_i\cdot E[N_i(T)]$$

其中 $\Delta_i=\mu^*-\mu_i$ 是次优间隙（suboptimality gap），$N_i(T)$ 是臂 $i$ 在前 $T$ 步被拉动的次数。最小化遗憾等价于在交互中学习未知均值的同时最大化累积期望奖励；最小的间隙 $\Delta_{\min}$ 决定学习难度，间隙越小越难区分次优臂与最优臂。<span data-citation="" data-hash="c2493c81" data-page="3" data-label="p.3"></span>

### 探索与利用权衡

若已知所有均值，学习者永远拉均值 $\mu^*$ 的臂即可。均值未知，因此每次拉动都有双重角色：既收集奖励（利用，exploitation），又获取关于奖励分布的信息（探索，exploration），这就是探索与利用权衡（exploration-exploitation tradeoff）。

纯贪心策略用观测样本估计各臂均值并总拉经验最优臂。设臂 1 真均值 0.5、臂 2 真均值 0.6；各拉一次后臂 1 幸运地得到 1.0、臂 2 不幸得到 0.0，贪心学习者的估计变成 1.0 对 0.0，可能再也不回访臂 2。此时遗憾随 $T$ 线性增长——学习者以正概率卡在次优臂上。因此好的 bandit 算法必须主动降低“仍有可能最优”的臂的不确定性。<span data-citation="" data-hash="c2493c81" data-page="4" data-label="p.4"></span>

### epsilon-greedy

epsilon-greedy 以概率 $1-\epsilon$ 拉经验最优臂，以概率 $\epsilon$ 在所有臂上均匀随机拉动；标准调度取 $\epsilon_t=\min(1, K/(d^2 t))$，$d>0$ 为常数。

合适调度下每个臂都被采样无穷多次，经验均值收敛到真均值，探索比例趋于 0。间隙固定且较大时，带衰减调度的期望遗憾为 $O(\log T)$，但对最小间隙的依赖很差：界中出现 $1/\Delta_{\min}^2$。优点是简单、稳健、易于分布式实现；主要弱点是均匀探索而非聚焦于接近当前领先者的臂，且有限时间表现对调度参数敏感。<span data-citation="" data-hash="c2493c81" data-page="5" data-label="p.5"></span>

### UCB1：面对不确定性保持乐观

UCB1 的思想是面对不确定性保持乐观（optimism in the face of uncertainty）：给每个臂一个乐观分数。臂 $i$ 被拉 $n_i$ 次、经验均值为 $\hat\mu_i$ 时，UCB1 指数为

$$UCB_i(t)=\hat\mu_i+\sqrt{\frac{2\ln t}{n_i}}$$

学习者选择指数最大的臂，前 $K$ 步先各拉一次以建立初始估计。置信半径由 Hoeffding 不等式（有界随机变量）导出：以高概率真均值落在 $[\hat\mu_i-c_i,\ \hat\mu_i+c_i]$ 内。$\ln t$ 增长很慢，所以常被拉的臂 bonus 收缩；久未尝试的臂保留较大 bonus，最终会被探索。间隙固定时 UCB1 达到对数遗憾，常数通过 $1/\Delta_i$ 依赖间隙。<span data-citation="" data-hash="c2493c81" data-page="6" data-label="p.6"></span>

### Thompson sampling

Thompson sampling 是贝叶斯式探索。假设 Bernoulli 奖励模型，每个臂的成功概率有先验 $\mathrm{Beta}(\alpha_i,\beta_i)$；每次拉动后奖励为 1 则 $\alpha_i$ 加一，为 0 则 $\beta_i$ 加一。

每一步对每个臂从后验 $\mathrm{Beta}(\alpha_i,\beta_i)$ 独立抽一个样本 $\theta_i$，选样本最大的臂。于是选择臂 $i$ 的概率恰等于“臂 $i$ 均值最高”的后验概率。它自然自适应：不确定性高的臂后验宽，偶尔产生乐观样本而被探索；已被充分理解的次优臂后验集中在真均值附近，很少被选中。实践中表现常与 UCB 相当，并可干净地推广到上下文与批量设定；分析更复杂，因为后验采样分布是连续的。<span data-citation="" data-hash="c2493c81" data-page="7" data-label="p.7"></span>

### Lai-Robbins 下界与渐近最优性

不加假设时，没有算法能在所有 bandit 实例上做到次线性遗憾。Lai-Robbins 下界指出：对任意一致良好（uniformly good）的策略与任意固定实例，

$$\lim_{T\to\infty}\frac{R_T}{\ln T}\ \ge\ \sum_{i:\Delta_i>0}\frac{\Delta_i}{\mathrm{KL}(P_i\|P_*)}$$

其中 $P_*$ 是最优臂的奖励分布，$\mathrm{KL}$ 是 Kullback-Leibler 散度。直观上，要有把握地排除次优臂 $i$，必须收集足够样本使观测统计量能区分它与最优臂的分布；每次这样的比较约需 $\ln T/\mathrm{KL}(P_i\|P_*)$ 次拉动，故次优臂被拉次数随 $T$ 对数增长。UCB1 与 Thompson sampling 在许多参数族上渐近最优：遗憾主项常数与下界吻合。这也解释了平方根置信 bonus 与对数探索调度为何在 bandit 算法中反复出现。<span data-citation="" data-hash="c2493c81" data-page="8" data-label="p.8"></span>

### 非平稳老虎机

真实系统中奖励分布会漂移（推荐模型的点击率、网络拥塞、季节效应）。非平稳老虎机（non-stationary bandit）中每个臂的奖励分布可在未知时刻改变，或随轮次变化。三类常用策略：

1\. 滑动窗口估计：每个臂只保留最近 $W$ 个观测，在窗口内重算均值。
2\. 折扣估计：用遗忘因子 $\gamma\in(0,1)$ 加重近期观测的权重。
3\. 变化检测：监控奖励流中的分布偏移，检测到变化时重置该臂或缩小其置信 bonus。

窗口长度 $W$ 控制偏差-方差权衡：短窗口适应快但噪声大，长窗口估计准但反应慢。变化环境下的遗憾通常相对某个比较器序列度量，并包含正比于变化次数的项。<span data-citation="" data-hash="c2493c81" data-page="9" data-label="p.9"></span>

### 上下文老虎机与 LinUCB

上下文老虎机（contextual bandit）在选臂前先观测特征向量 $x_t\in\mathbb{R}^d$ 描述用户或情境；每个臂 $i$ 有未知参数 $\theta_i$，期望奖励线性：

$$E[r_t\mid a_t=i, x_t]=x_t^T\theta_i$$

LinUCB 为每个臂维护正则化设计矩阵 $A_i=\lambda I+\sum x_s x_s^T$ 与向量 $b_i=\sum r_s x_s$（求和只在该臂被拉动的轮次上），估计 $\hat\theta_i=A_i^{-1}b_i$，并计算置信 bonus $\alpha\sqrt{x_t^T A_i^{-1}x_t}$，选“估计奖励 + bonus”最大的臂。当 $x_t$ 方向上的数据增多时 bonus 收缩，因此算法会探索信息量大的上下文。LinUCB 在新闻与内容推荐上表现强劲，并把 bandit 与线性回归、岭估计、在线学习联系起来。<span data-citation="" data-hash="c2493c81" data-page="10" data-label="p.10"></span>

### 跨领域应用

- 临床试验与自适应治疗分配：每个病人是一轮、疗法是臂、疗效是奖励；bandit 可减少对劣质疗法的暴露，但安全与监管约束通常要求谨慎先验、停止规则与人工监督。
- 在线广告与内容推荐：探索创意、标题或文章以学习点击率，同时保护用户体验；设备、时段、浏览历史等上下文特征支持个性化分配。
- 网络路由与资源分配：在延迟与吞吐未知的路径或服务器间选择；奖励可能延迟或截断，流量模式变化使环境非平稳。
- A/B testing：固定时长实验对两个变体等量分配；bandit 随时间自适应分配可能更高效，但会复杂化标准显著性检验，需要谨慎的推断。

<span data-citation="" data-hash="c2493c81" data-page="11" data-label="p.11"></span>

### 实践陷阱与安全

- 延迟反馈：奖励可能在动作后数分钟或数小时才到达，朴素算法会更新错误的臂或浪费拉动；对策包括归因窗口、待处理奖励队列与延迟观测估计器。
- 批量约束：产品系统可能用同一模型批量更新多条推荐；批量 bandit 需处理共享探索并避免相关性的集体崩塌。
- 反馈回路与日志偏差：策略只能观测自己所选动作的奖励；逆倾向得分、replay 等离线策略评估（off-policy evaluation）需要重叠性并谨慎截断（clipping）。
- 安全与护栏：约束安全动作的最小概率、对敏感内容限制探索、监控伤害信号并保留人工升级通道。bandit 只优化被给定的奖励，因此奖励设计、审计与透明性至关重要。
- 评估：跟踪累积遗憾与简单遗憾、各臂拉动次数、置信区间覆盖率，并在留出日志数据上做反事实估计。

<span data-citation="" data-hash="c2493c81" data-page="12" data-label="p.12"></span>

### 数值算例

三臂的真实成功概率为 $\mu_1=0.30,\ \mu_2=0.50,\ \mu_3=0.55$。各臂先拉一次，观测奖励为 (1, 0, 0)，经验均值分别是 1.0、0.0、0.0。在 $t=3$ 时 UCB1 分数：

- 臂 1：$1.0+\sqrt{2\ln 3/1}\approx 2.48$
- 臂 2：$0.0+\sqrt{2\ln 3/1}\approx 1.48$
- 臂 3：$0.0+\sqrt{2\ln 3/1}\approx 1.48$

臂 1 被再次选中，说明一次幸运的拉动会换来更多探索；继续拉动后它的经验均值向 0.30 回落、bonus 收缩，其他臂获得追赶机会。对 Thompson sampling，取 $\mathrm{Beta}(1,1)$ 先验，上述奖励之后后验为臂 1 的 $\mathrm{Beta}(2,1)$ 与臂 2、3 的 $\mathrm{Beta}(1,2)$；采样值在臂 1 约 0.67、其余约 0.33 附近波动，偶尔臂 2 或臂 3 采到高值而被探索。<span data-citation="" data-hash="c2493c81" data-page="13" data-label="p.13"></span>

### 小结与练习

要点：bandit 形式化了未知奖励下的序贯决策，遗憾度量学习的代价；epsilon-greedy 简单但均匀探索，UCB1 用置信界集中探索，Thompson sampling 通过后验不确定性探索；基本下界表明固定间隙问题必须付对数遗憾；扩展覆盖非平稳奖励、上下文特征、延迟反馈、批量更新与安全约束。<span data-citation="" data-hash="c2493c81" data-page="14" data-label="p.14"></span>

练习：
1\. 推导 UCB1 所用的 Hoeffding 置信区间，并解释 bonus 为何使用 $\ln t$。
2\. 在三臂例子上模拟 epsilon-greedy、UCB1、Thompson sampling 并画出累积遗憾。
3\. 证明 Thompson sampling 的后验 Beta 参数与伪计数解释一致。
4\. 为逐小时流量漂移的推荐 feed 设计非平稳 bandit 方案，包含变化检测器与安全护栏。

延伸阅读：*Bandit Algorithms*。
