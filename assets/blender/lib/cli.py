import argparse
import sys


def parse_args(configure):
    """Parse the arguments after `--` on the Blender command line."""
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    configure(parser)
    return parser.parse_args(argv)
