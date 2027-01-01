import { describe, expect, it } from 'vitest';
import { LOD_BANDS, bandOfNode, lodNodeName } from './lod';

describe('bandOfNode', () => {
  it.each([
    ['body_lodH', 'lodH'],
    ['body_lod0', 'lod0'],
    ['top_01_fixture_vest_lod1', 'lod1'],
    ['headwear_01_fixture_cap_lod2', 'lod2'],
  ])('reads the band at the end of %s', (name, band) => {
    expect(bandOfNode(name)).toBe(band);
  });

  it.each(['', 'body', 'lod0', 'xlod0', 'body_lod3', 'body_LOD0', 'body_lod0_extra'])(
    'finds no band in "%s"',
    (name) => {
      expect(bandOfNode(name)).toBeNull();
    },
  );

  it('reads back the band that lodNodeName writes', () => {
    expect(lodNodeName('body', 'lod1')).toBe('body_lod1');
    for (const band of LOD_BANDS) expect(bandOfNode(lodNodeName('body', band))).toBe(band);
  });
});
