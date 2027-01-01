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


def negative_controls():
    """Uniform locks fail; so do locks that vary in only one of width and length."""
    varied = [0.040, 0.046, 0.052, 0.058, 0.034] * 6
    same = [0.046] * 30
    assert check(list(zip(same, same)))[2], 'uniform locks pass the hair gate'
    assert check(list(zip(varied, same)))[2], 'locks varying only in width pass the hair gate'
    assert check(list(zip(same, varied)))[2], 'locks varying only in length pass the hair gate'
    mild = [0.044, 0.046, 0.048] * 10
    assert check(list(zip(mild, mild)))[2], 'locks with only a 4 percent spread pass the hair gate'
    assert not check(list(zip(varied, varied)))[2], 'varied locks fail the hair gate'
