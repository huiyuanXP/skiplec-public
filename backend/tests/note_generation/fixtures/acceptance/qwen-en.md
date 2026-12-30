# Exploration Regret and Bandit Algorithms

## Bandit Setup, Algorithms, Bounds, and Extensions

This lecture formalizes sequential decision making under unknown rewards as the multi-armed bandit problem, proceeding from the formal setup and regret objective through epsilon-greedy, UCB1, and Thompson sampling, lower bounds, and non-stationary, contextual, and practical extensions; by the end you should be able to prove simple regret bounds, derive the UCB index from Hoeffding's inequality, update a Beta posterior, and choose an algorithm for a delayed-feedback deployment. <span data-citation="" data-hash="c2493c81" data-page="2" data-label="p.2"></span>*

### Problem Setup and Regret

A **multi-armed bandit** is a sequential decision problem in which a learner repeatedly chooses one of $K$ arms and receives random rewards from unknown arm-specific distributions. <span data-citation="" data-hash="c2493c81" data-page="3" data-label="p.3"></span>* Formally, at each time step $t = 1, \ldots, T$ the learner selects an arm $a_t \in \{1, \ldots, K\}$ and observes a reward $X_t$ drawn independently from an unknown distribution $P_{a_t}$ supported on $[0, 1]$. Let $\mu_i = E[X \mid \text{arm } i]$ be the unknown mean of arm $i$ and $\mu^* = \max_i \mu_i$; a policy $\pi$ maps the history of actions and rewards to a distribution over arms. The standard objective is to minimize **regret**, the expected loss relative to always playing an optimal arm, measured as the difference between the maximum possible cumulative reward and the learner's actual expected cumulative reward:
$$R_T = T \cdot \mu^* - E\left[\sum_{t=1}^{T} X_{a_t}\right] = \sum_{i=1}^{K} \Delta_i \cdot E[N_i(T)],$$
where $\Delta_i = \mu^* - \mu_i$ is the **suboptimality gap** of arm $i$ (the difference between the optimal arm's mean reward and arm $i$'s) and $N_i(T)$ is the number of times arm $i$ is pulled. Regret is thus a weighted sum of suboptimal pull counts: a good policy keeps $E[N_i(T)]$ small for arms with large $\Delta_i$. Minimizing regret is equivalent to maximizing expected cumulative reward while learning the unknown means through interaction.

### Exploration versus Exploitation

Because the means are unknown, every pull has two roles: **exploitation**, the act of selecting arms believed to be optimal to collect immediate reward, and **exploration**, the act of selecting arms mainly to reduce uncertainty about their reward distributions. <span data-citation="" data-hash="c2493c81" data-page="4" data-label="p.4"></span>* If the learner knew all means, it would always pull an arm with mean $\mu^*$. A purely greedy strategy — always pick the current empirical leader — can fail badly: suppose arm 1 has true mean 0.5 and arm 2 has 0.6, but the first pull of arm 1 luckily yields 1.0 while the first pull of arm 2 unluckily yields 0.0; the greedy learner then estimates 1.0 versus 0.0 and may never revisit arm 2, incurring regret linear in $T$ with positive probability. A good bandit algorithm must therefore deliberately reduce uncertainty about arms that could plausibly be optimal.

### Epsilon-Greedy

**Epsilon-greedy** is a bandit policy that plays the current empirical best arm with probability $1 - \epsilon$ and a uniformly random arm with probability $\epsilon$. <span data-citation="" data-hash="c2493c81" data-page="5" data-label="p.5"></span>* A standard schedule sets $\epsilon_t = \min(1, K / (d^2 t))$ for a constant $d > 0$. With a suitable schedule each arm is sampled infinitely often, so empirical means converge to true means while the fraction of exploration pulls vanishes; for fixed, large gaps the expected regret is $O(\log T)$. Its main weaknesses: the bound contains a $1 / \Delta_{min}^2$ dependence on the smallest gap $\Delta_{min}$, exploration is uniform rather than focused on arms close to the current leader, and finite-time performance is sensitive to the schedule parameters. It remains simple, robust, and easy to distribute.

### UCB1

**UCB1** is an optimistic bandit policy that selects the arm with the largest empirical mean plus a Hoeffding-based confidence bonus. <span data-citation="" data-hash="c2493c81" data-page="6" data-label="p.6"></span>* After $n_i$ pulls of arm $i$ with empirical mean $\hat{\mu}_i$, the UCB1 index is
$$UCB_i(t) = \hat{\mu}_i + \sqrt{\frac{2 \ln t}{n_i}},$$
and the learner plays the arm with the largest index. The first $K$ pulls try each arm once to establish initial estimates. The bonus is a confidence radius from Hoeffding's inequality for bounded random variables: with high probability the true mean lies within the interval $[\hat{\mu}_i - c_i, \hat{\mu}_i + c_i]$ with $c_i = \sqrt{2 \ln t / n_i}$. Since $\ln t$ grows slowly, an arm that is pulled often receives a shrinking bonus, while an arm that has not been tried recently keeps a relatively large bonus and eventually gets explored. For fixed gaps, UCB1 achieves logarithmic regret, with a constant that depends on the gaps through $1 / \Delta_i$.

### Thompson Sampling

**Thompson sampling** is a Bayesian bandit policy that samples each arm's reward parameter from its posterior distribution and plays the arm with the best sampled value. <span data-citation="" data-hash="c2493c81" data-page="7" data-label="p.7"></span>* Assume a Bernoulli reward model with a $\text{Beta}(\alpha_i, \beta_i)$ prior on each arm's success probability; after each pull, increment $\alpha_i$ if the reward is 1 and $\beta_i$ if it is 0. At every step, draw an independent sample $\theta_i$ from the posterior $\text{Beta}(\alpha_i, \beta_i)$ for each arm and play the arm with the largest sampled $\theta_i$; the probability of choosing arm $i$ equals the posterior probability that arm $i$ has the highest mean. Thompson sampling is naturally adaptive: arms with high uncertainty have wide posteriors and occasionally produce optimistic samples, while well-understood suboptimal arms concentrate near their true means and are rarely selected. It often performs as well as UCB in practice and extends cleanly to contextual and batched settings; its analysis is more involved because the posterior sampling distribution is continuous.

### Lower Bounds and Asymptotic Optimality

No algorithm can achieve sublinear regret on every bandit instance without making assumptions. The **Lai-Robbins lower bound** is a fundamental asymptotic lower bound stating that any uniformly good policy on a fixed bandit instance must incur regret at least on the order of a KL-divergence-weighted logarithm of $T$:
$$\lim_{T \to \infty} \frac{R_T}{\ln T} \ge \sum_{i: \Delta_i > 0} \frac{\Delta_i}{\mathrm{KL}(P_i \| P_*)},$$
where $P_*$ is the reward distribution of an optimal arm and $\mathrm{KL}$ denotes Kullback-Leibler divergence. <span data-citation="" data-hash="c2493c81" data-page="8" data-label="p.8"></span>* Intuitively, to rule out a suboptimal arm $i$ with confidence, the learner must collect enough samples that the observed reward statistics distinguish $P_i$ from $P_*$; each such comparison requires roughly $\ln T / \mathrm{KL}(P_i \| P_*)$ pulls, so the number of times a suboptimal arm is pulled grows logarithmically in $T$. UCB1 and Thompson sampling are asymptotically optimal for many parametric families: their leading regret constant matches the Lai-Robbins bound. This explains why the square-root confidence bonus and logarithmic exploration schedules appear repeatedly across bandit algorithms.

### Non-Stationary Bandits

In a **non-stationary bandit**, one or more arm reward distributions change over time: a recommendation model's click-through rates drift, network congestion shifts, and seasonal effects alter demand. <span data-citation="" data-hash="c2493c81" data-page="9" data-label="p.9"></span>* Three common strategies:
1. **Sliding-window estimators**: keep only the last $W$ observations for each arm and recompute means over the window.
2. **Discounted estimators**: weight recent observations more heavily using a forgetting factor $\gamma \in (0, 1)$.
3. **Change detection**: monitor reward streams for distribution shifts and reset or reduce an arm's confidence bonus when a change is detected.

The window length $W$ controls a bias-variance tradeoff: a short window adapts quickly but is noisy, while a long window estimates stationary means accurately but reacts slowly. Regret in changing environments is typically measured against a comparator sequence and includes a term proportional to the number of changes.

### Contextual Bandits and LinUCB

In a **contextual bandit**, the learner observes a context or feature vector before choosing an arm. <span data-citation="" data-hash="c2493c81" data-page="10" data-label="p.10"></span>* Here the learner observes a feature vector $x_t \in \mathbb{R}^d$ describing the user or situation; each arm $i$ has an unknown parameter vector $\theta_i$, and the expected reward is linear:
$$E[r_t \mid a_t = i, x_t] = x_t^\top \theta_i.$$
**LinUCB** is a contextual bandit algorithm that uses a linear reward model with arm-specific ridge estimates and confidence bonuses. It maintains a regularized design matrix $A_i = \lambda I + \sum x_s x_s^\top$ and a vector $b_i = \sum r_s x_s$ over the rounds where arm $i$ was played (with regularization parameter $\lambda > 0$), estimates $\hat{\theta}_i = A_i^{-1} b_i$, and computes a confidence bonus $\alpha \sqrt{x_t^\top A_i^{-1} x_t}$ scaled by $\alpha$; the chosen arm maximizes the sum of the estimated reward and the bonus. The bonus shrinks as more data arrive in the direction of $x_t$, so the algorithm explores information-rich contexts. LinUCB has strong empirical performance in news and content recommendation and connects bandits to linear regression, ridge estimation, and online learning.

### Applications Across Domains

<span data-citation="" data-hash="c2493c81" data-page="11" data-label="p.11"></span>*
- **Clinical trials and adaptive treatment allocation**: each patient is a round, treatments are arms, and outcomes are rewards; bandit methods can reduce exposure to inferior treatments, but safety and regulatory constraints usually require careful priors, stopping rules, and oversight.
- **Online advertising and content recommendation**: explore creative variants, headlines, or articles to learn click-through rates while protecting user experience; context features such as device, time of day, and browsing history enable personalized allocation.
- **Network routing and resource allocation**: choose among paths or servers with unknown latency and throughput; rewards may be delayed or truncated, and the environment is non-stationary because traffic patterns change.
- **A/B testing**: fixed-horizon experiments compare two variants with equal allocation; bandits adapt allocation over time and can be more efficient, but they complicate standard significance testing and require careful inference.

### Practical Pitfalls and Safety

<span data-citation="" data-hash="c2493c81" data-page="12" data-label="p.12"></span>*
- **Delayed feedback**: a practical bandit setting in which the reward for an action is observed only after a delay, sometimes minutes or hours; naive algorithms update the wrong arm or waste the pull. Solutions include attribution windows, pending-reward queues, and delayed-observation estimators.
- **Batch constraints**: product systems may update multiple recommendations in a batch using the same model; batch bandits must account for shared exploration and avoid correlated collapses.
- **Feedback loops and logging bias**: a policy only observes rewards for the actions it chooses. **Off-policy evaluation** is a method for estimating policy value from logged data using importance weighting or replay, subject to overlap and clipping; methods such as inverse propensity scoring and replay fall in this category.
- **Safety and guardrails**: constrain the minimum probability of a safe action, cap exploration for sensitive content, monitor harm signals, and use human escalation; a bandit algorithm optimizes the reward it is given, so reward design, auditing, and transparency are essential.
- **Evaluation**: track cumulative and simple regret, per-arm pull counts, confidence-interval coverage, and counterfactual estimates on a held-out logged dataset.

### Worked Numerical Example

<span data-citation="" data-hash="c2493c81" data-page="13" data-label="p.13"></span>* Suppose three arms have true success probabilities $\mu_1 = 0.30$, $\mu_2 = 0.50$, and $\mu_3 = 0.55$. After initial pulls of each arm once, the observed rewards are 1 for arm 1 and 0 for arms 2 and 3, so the empirical means are 1.0, 0.0, and 0.0. At $t = 3$, the UCB1 scores are:
- Arm 1: $1.0 + \sqrt{2 \ln 3 / 1} \approx 2.48$
- Arm 2: $0.0 + \sqrt{2 \ln 3 / 1} \approx 1.48$
- Arm 3: $0.0 + \sqrt{2 \ln 3 / 1} \approx 1.48$

Arm 1 is selected again, illustrating that a lucky early pull earns more exploration. With more pulls, its empirical mean falls toward 0.30 while its bonus shrinks, and the other arms receive chances to catch up. For Thompson sampling with $\text{Beta}(1, 1)$ priors, after those rewards the posteriors are $\text{Beta}(2, 1)$ for arm 1 and $\text{Beta}(1, 2)$ for arms 2 and 3; the sampled values fluctuate around 0.67 for arm 1 and 0.33 for the others, so occasionally arm 2 or arm 3 samples high and gets explored.

### Exercises and Further Reading

Key takeaways: bandits formalize sequential decisions under unknown rewards and regret measures the cost of learning; epsilon-greedy is simple but explores uniformly, UCB1 concentrates exploration using confidence bounds, and Thompson sampling explores through posterior uncertainty; fundamental lower bounds show logarithmic regret is necessary for fixed-gap problems; extensions address non-stationary rewards, contextual features, delayed feedback, batch updates, and safety constraints. Exercises: (1) derive the Hoeffding confidence interval used in UCB1 and explain why the bonus uses $\ln t$; (2) simulate epsilon-greedy, UCB1, and Thompson sampling on the three-arm example and plot cumulative regret; (3) show that the posterior Beta parameters for Thompson sampling match the pseudo-count interpretation; (4) propose a non-stationary bandit design for a recommendation feed with hourly traffic shifts, including a change detector and safety guardrails. Further reading: *Bandit Algorithms*.
