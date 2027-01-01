import struct
import zlib

import numpy as np


def _chunk(kind, data):
    body = kind + data
    return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)


def write_png(path, pixels):
    """Write an 8-bit grey, RGB or RGBA PNG from a (height, width[, channels]) uint8 array.

    Written by hand so the bytes are exact and deterministic: no colour management, no metadata.
    """
    pixels = np.ascontiguousarray(pixels, dtype=np.uint8)
    if pixels.ndim == 2:
        pixels = pixels[:, :, None]
    height, width, channels = pixels.shape
    colour_type = {1: 0, 3: 2, 4: 6}[channels]
    rows = np.concatenate([np.zeros((height, 1), dtype=np.uint8), pixels.reshape(height, -1)], axis=1)
    header = struct.pack('>IIBBBBB', width, height, 8, colour_type, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n' + _chunk(b'IHDR', header)
    png += _chunk(b'IDAT', zlib.compress(rows.tobytes(), 9)) + _chunk(b'IEND', b'')
    with open(path, 'wb') as handle:
        handle.write(png)
