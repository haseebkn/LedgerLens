"""Planning approximation for equally sized changes only.

Stable repeated baseline, independent cases, equal nonzero changes.
A case declines, improves or ties with probabilities down, up and 1-down-up.
At fixed discordance k, sum the lower tail for the count of improvements.
This omits unequal steps and baseline variability in the implemented test.
"""
import json
from math import comb, fsum


def probability(n, k, p):
    return comb(n, k) * p**k * (1-p)**(n-k)


def power(n, down, up=0):
    if not (isinstance(n, int) and n >= 0 and 0 <= down <= 1 and 0 <= up <= 1 and down + up <= 1):
        raise ValueError("Invalid probabilities or sample size")
    if down == 0:
        return 0.0
    q = down + up
    if up == 0:
        return fsum(probability(n, k, down) for k in range(6, n+1))
    terms = []
    for k in range(6, n+1):
        null_tail = 0
        for j in range((k+1)//2):
            null_tail += comb(k, j)
            if 40 * null_tail > 2**k:  # 2 * tail > .05
                break
            terms.append(probability(n, k, q) * probability(k, j, up/q))
    return fsum(terms)


def design():
    assert power(5, 1) == 0 and power(6, 1) == 1
    assert abs(power(6, .9, .1) - .9**6) < 1e-12
    assert abs(power(6, .6, .2) - .6**6) < 1e-12
    assert power(100, .5, .5) <= .025
    for decline in (.05, .10, .20):
        minimum = next(n for n in range(6, 500) if power(n, decline) >= .8)
        yield {"net_decline": decline, "minimum_n_80pct_no_improvements": minimum,
               "sensitivity": [{"n": n, "decline_only": power(n, decline),
                                "with_5pct_improving": power(n, decline+.05, .05)}
                               for n in (25, 45, 95, 100)]}


if __name__ == "__main__":
    print(json.dumps(list(design()), indent=2))
