"""Helper for negative controls: they call the asserting wrappers the build calls, so removing an assertion fails them."""


def must_fail(fn, *args, **kwargs):
    """Call an enforcing function that must raise AssertionError on this input; return the message."""
    try:
        fn(*args, **kwargs)
    except AssertionError as error:
        return str(error)
    raise AssertionError(f'{getattr(fn, "__name__", fn)} accepted input that must fail')
