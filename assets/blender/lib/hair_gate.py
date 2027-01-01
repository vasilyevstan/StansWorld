"""Hair gate (pure python): the back and side locks must differ in length and width (no scales or pine cone)."""
import statistics

MIN_CV = 0.10


def cv(values):
    return statistics.pstdev(values) / statistics.mean(values)


def check(sizes):
    """sizes: (half width, half length) per lock. Returns (width cv, length cv, failures)."""
    cw, cl = cv([s[0] for s in sizes]), cv([s[1] for s in sizes])
    fails = [f'{n} spread {c:.3f} < {MIN_CV}' for n, c in (('width', cw), ('length', cl)) if c < MIN_CV]
    return cw, cl, fails
