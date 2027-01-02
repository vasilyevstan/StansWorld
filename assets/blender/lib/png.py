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


def read_png(path):
    """Read back a PNG written by write_png (8-bit, filter type 0, not interlaced) as a (height, width, channels) uint8 array."""
    data = open(path, 'rb').read()
    assert data[:8] == b'\x89PNG\r\n\x1a\n', f'{path} is not a PNG'
    pos, idat, header = 8, b'', None
    while pos < len(data):
        size, kind = struct.unpack('>I4s', data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + size]
        if kind == b'IHDR':
            header = struct.unpack('>IIBBBBB', body)
        elif kind == b'IDAT':
            idat += body
        pos += 12 + size
    width, height, depth, colour_type, _comp, _filter, interlace = header
    channels = {0: 1, 2: 3, 6: 4}[colour_type]
    assert depth == 8 and interlace == 0, f'{path}: only 8-bit non-interlaced PNGs are read'
    rows = np.frombuffer(zlib.decompress(idat), np.uint8).reshape(height, 1 + width * channels)
    assert not rows[:, 0].any(), f'{path}: only filter type 0 is read'
    return rows[:, 1:].reshape(height, width, channels).copy()
