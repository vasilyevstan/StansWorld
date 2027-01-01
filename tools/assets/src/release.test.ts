import {
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkRuntimeAssets } from './check';
import { diskReader } from './files';
import { type PackCheck, checkRuntimePack } from './format';
import {
  type BuildRecord,
  type Manifest,
  ManifestError,
  emptyManifest,
  serialiseManifest,
  verifyFiles,
} from './manifest';
import { sha256Hex } from './maps';
import type { MapSlot } from './materials';
import {
  type KtxOptions,
  type TestPack,
  commitPack,
  makeCheckablePack,
  snapshot,
  testRecord,
  tinyChecks,
} from './packTesting';
import { makePipe, runWatched } from './pipeTesting';
import {
  ReleaseError,
  type RuntimeFolder,
  assembleTree,
  findLeftovers,
  inspectRuntimeFolder,
  judgeRuntimeFolder,
  promoteTree,
  readManifest,
} from './release';

// A promotion is a few renames and one removal; a test makes one of them fail and lets every other call through.
// The order in which a disk lists a folder is the disk's business, so a test can reverse it.
// What an open rejected with can be read back, to see that it is passed on as it is.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    readdir: vi.fn(actual.readdir),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
  };
});

// A test can act between verifying a staged copy and the step that follows it.
vi.mock('./manifest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./manifest')>();
  return { ...actual, verifyFiles: vi.fn(actual.verifyFiles) };
});

const checksFor = async (target: string) => (target === 'tiny' ? tinyChecks : undefined);

let scratch: string;
const at = (...parts: string[]) => path.join(scratch, ...parts);

beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-release-'));
});
afterEach(async () => {
  vi.mocked(open).mockReset();
  vi.mocked(readdir).mockReset();
  vi.mocked(rename).mockReset();
  vi.mocked(rm).mockReset();
  vi.mocked(verifyFiles).mockReset();
  await rm(scratch, { recursive: true, force: true });
});

/** The next renames behave as listed: 'real' runs the real rename, anything else is what that call rejects with. */
async function scriptRenames(...steps: unknown[]): Promise<void> {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  for (const step of steps) {
    if (step === 'real') vi.mocked(rename).mockImplementationOnce(actual.rename as never);
    else vi.mocked(rename).mockRejectedValueOnce(step);
  }
}

/** Every rename the code under test made, as base names with the random token made readable. */
const renamed = () =>
  vi
    .mocked(rename)
    .mock.calls.map(([from, to]) =>
      [from, to].map((name) => path.basename(String(name)).replace(/-[0-9a-f]{8}$/, '-TOKEN')),
    );

const exists = async (target: string) => (await lstat(target).catch(() => null)) !== null;

/** The names in the scratch folder, sorted: what a promotion leaves next to the runtime folder shows here. */
const entries = async () => (await readdir(scratch)).sort();

type Overrides = Partial<Record<MapSlot, KtxOptions>>;

interface Built {
  pack: TestPack;
  checked: PackCheck;
  record: BuildRecord;
}

/** What a build has in hand when it assembles: a pack written to `out`, as checked, with its record. */
async function build(
  out: string,
  gltf = 'characters/test.gltf',
  overrides: Overrides = {},
): Promise<Built> {
  const pack = await makeCheckablePack(out, gltf, overrides);
  return { pack, checked: await checkRuntimePack(gltf, diskReader(out)), record: testRecord(pack) };
}

/** Add one pack to a runtime folder the way a promotion leaves it: the files and their manifest. */
async function commitTo(
  root: string,
  gltf: string,
  overrides: Overrides = {},
  base = emptyManifest(),
) {
  const pack = await makeCheckablePack(root, gltf, overrides);
  return { pack, manifest: await commitPack(pack, testRecord(pack), base) };
}

const assemble = (built: Built, out: string, tree: string, base: string | null) =>
  assembleTree({
    out,
    tree,
    base,
    gltf: built.pack.gltf,
    pack: built.checked,
    record: built.record,
  });

const binOf = (pack: TestPack) => pack.gltf.replace(/\.gltf$/, '.bin');
const filesOf = (pack: TestPack) => [pack.gltf, binOf(pack), ...Object.values(pack.textures)];

/** Every file a tree holding these packs has, manifest included, in the order `snapshot` lists them. */
const namesOf = (...packs: TestPack[]) =>
  [...new Set([...packs.flatMap(filesOf), 'manifest.json'])].sort();

describe('readManifest', () => {
  it('is the empty manifest for a folder that has none, or that does not exist yet', async () => {
    await mkdir(at('bare'));
    await writeFile(at('bare', 'note.txt'), 'x');
    const empty = { version: 1, files: {}, textures: {}, packs: {} };
    expect(await readManifest(at('bare'))).toEqual(empty);
    expect(await readManifest(at('not-there-yet'))).toEqual(empty);
  });

  it('reads back the manifest a commit wrote', async () => {
    const { pack, manifest } = await commitTo(at('runtime'), 'characters/test.gltf');
    const read = await readManifest(at('runtime'));
    expect(read).toEqual(manifest);
    expect(Object.keys(read.packs)).toEqual(['characters/test.gltf']);
    expect(Object.keys(read.files)).toEqual(
      namesOf(pack).filter((name) => name !== 'manifest.json'),
    );
  });

  it('refuses a broken manifest instead of treating the folder as empty', async () => {
    await mkdir(at('broken'));
    await writeFile(at('broken', 'manifest.json'), '{"version": 1,');
    const reading = readManifest(at('broken'));
    await expect(reading).rejects.toBeInstanceOf(ManifestError);
    await expect(reading).rejects.toThrow('manifest.json is not valid JSON');
  });

  it('does not mistake an empty manifest file for a missing one', async () => {
    await mkdir(at('empty'));
    await writeFile(at('empty', 'manifest.json'), '');
    await expect(readManifest(at('empty'))).rejects.toThrow('manifest.json is not valid JSON');
  });

  it('does not hide a read error that is not "no such file", and says which file it was', async () => {
    await mkdir(at('odd', 'manifest.json'), { recursive: true });
    const reading = readManifest(at('odd'));
    await expect(reading).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(reading).rejects.toThrow(/^manifest\.json cannot be read \(EISDIR/);
  });

  it('says which file it was when a link to a device stands in the place of the manifest', async () => {
    await mkdir(at('device'));
    await symlink('/dev/null', at('device', 'manifest.json'));
    await expect(readManifest(at('device'))).rejects.toThrow(
      'manifest.json cannot be read (it is a device, not a regular file)',
    );
  });
});

describe('findLeftovers', () => {
  it('lists the generations a promotion stages or parks next to the folder, and nothing else', async () => {
    await mkdir(at('assets'));
    for (const name of [
      'assets.previous-0a1b2c3d',
      'assets.next-ffeeddcc',
      'assets.next-00000000',
      'assets.nextdoor',
      'assets-old',
      'other.next-11223344',
    ]) {
      await mkdir(at(name));
    }
    await writeFile(at('assets.next-file'), 'an entry of any kind counts');
    expect(await findLeftovers(at('assets'))).toEqual([
      'assets.next-00000000',
      'assets.next-ffeeddcc',
      'assets.next-file',
      'assets.previous-0a1b2c3d',
    ]);
  });

  it('finds none when the folder has no such neighbours, or its parent does not exist', async () => {
    await mkdir(at('assets'));
    expect(await findLeftovers(at('assets'))).toEqual([]);
    expect(await findLeftovers(at('no-parent', 'assets'))).toEqual([]);
  });

  it('lists them in name order, whichever order the disk reports them in', async () => {
    const names = ['assets.next-00000000', 'assets.next-11111111', 'assets.previous-22222222'];
    for (const name of names) await mkdir(at(name));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementationOnce((async (folder: string) =>
      (await actual.readdir(folder)).sort().reverse()) as never);

    expect(await findLeftovers(at('assets'))).toEqual(names);
  });

  it.each(['/', '/.', '//'])(
    'finds the same neighbours when the folder is spelled with %j at the end',
    async (ending) => {
      await mkdir(at('assets'));
      await mkdir(at('assets.next-ffeeddcc'));
      await mkdir(at('assets.previous-0a1b2c3d'));
      expect(await findLeftovers(at('assets') + ending)).toEqual([
        'assets.next-ffeeddcc',
        'assets.previous-0a1b2c3d',
      ]);
    },
  );
});

/** What `assets:check` says about a folder and its neighbours when the folder is judged good as soon as a real one is there. */
async function checkRuntimeFolder(root: string) {
  const folder = await inspectRuntimeFolder(root);
  return { findings: judgeRuntimeFolder(folder, folder.present), usable: folder.blocked === null };
}

describe('the runtime folder and its neighbours', () => {
  it('has nothing to say about a real folder without neighbours, or one that is not there yet', async () => {
    await mkdir(at('assets'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({ findings: [], usable: true });
    expect(await checkRuntimeFolder(at('later'))).toEqual({ findings: [], usable: true });
  });

  it('refuses a link in the place of the folder, without looking through it', async () => {
    await mkdir(at('real'));
    await symlink(at('real'), at('assets'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: ['assets is a link; the runtime folder must be a real folder'],
      usable: false,
    });
  });

  it('refuses a file in the place of the folder', async () => {
    await writeFile(at('assets'), 'not a folder');
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: ['assets is not a folder; the runtime folder must be a real folder'],
      usable: false,
    });
  });

  it('names a generation left next to a folder that is there: the folder is complete, so delete it', async () => {
    await mkdir(at('assets'));
    await mkdir(at('assets.previous-aabbccdd'));
    await mkdir(at('assets.next-0a1b2c3d'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: [
        'assets.next-0a1b2c3d is left over from a promotion that did not finish: delete it',
        'assets.previous-aabbccdd is left over from a promotion that did not finish: delete it',
      ],
      usable: true,
    });
  });

  it('tells how to get the old generation back when the folder itself is missing', async () => {
    await mkdir(at('assets.previous-aabbccdd'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: [
        'assets is missing and assets.previous-aabbccdd holds the generation it replaced: ' +
          'rename assets.previous-aabbccdd back to assets',
      ],
      usable: true,
    });
  });

  it('tells nobody to delete the staged copy when the folder is missing and an old generation is parked: either may be the good one', async () => {
    await mkdir(at('assets.previous-aabbccdd'));
    await mkdir(at('assets.next-0a1b2c3d'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: [
        'assets is missing and 2 generations are left next to it ' +
          '(assets.next-0a1b2c3d, assets.previous-aabbccdd); only one of them can be assets: ' +
          'rename the one to keep and run assets:check, which then says which of the others ' +
          'are safe to delete',
      ],
      usable: true,
    });
  });

  it('tells nobody to rename one of several generations back: with more than one the state is ambiguous', async () => {
    await mkdir(at('assets.previous-aabbccdd'));
    await mkdir(at('assets.previous-11223344'));
    await mkdir(at('assets.next-0a1b2c3d'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: [
        'assets is missing and 3 generations are left next to it ' +
          '(assets.next-0a1b2c3d, assets.previous-11223344, assets.previous-aabbccdd); only one of ' +
          'them can be assets: rename the one to keep and run assets:check, which then says ' +
          'which of the others are safe to delete',
      ],
      usable: true,
    });
  });

  it('asks for a staged generation that is all there is to be renamed and checked, not deleted', async () => {
    await mkdir(at('assets.next-0a1b2c3d'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: [
        'assets is missing and assets.next-0a1b2c3d holds the generation a promotion was staging: ' +
          'rename assets.next-0a1b2c3d to assets and run assets:check on it',
      ],
      usable: true,
    });
  });

  it('counts every generation, and still says "delete it" for each of them while the folder is there', async () => {
    for (const name of ['assets.previous-aabbccdd', 'assets.previous-11223344']) {
      await mkdir(at(name));
    }
    expect((await checkRuntimeFolder(at('assets'))).findings[0]).toContain(
      'assets is missing and 2 generations are left next to it',
    );
    await mkdir(at('assets'));
    expect(await checkRuntimeFolder(at('assets'))).toEqual({
      findings: [
        'assets.previous-11223344 is left over from a promotion that did not finish: delete it',
        'assets.previous-aabbccdd is left over from a promotion that did not finish: delete it',
      ],
      usable: true,
    });
  });

  it.each(['/', '/.', '//'])(
    'refuses a link spelled with %j at the end: lstat would follow it',
    async (ending) => {
      await mkdir(at('real'));
      await symlink(at('real'), at('assets'));
      expect(await checkRuntimeFolder(at('assets') + ending)).toEqual({
        findings: ['assets is a link; the runtime folder must be a real folder'],
        usable: false,
      });
    },
  );

  it('sees what stands there without reading through it: a folder, a link, a file, nothing', async () => {
    await mkdir(at('real'));
    await symlink(at('real'), at('link'));
    await writeFile(at('file'), 'x');
    await mkdir(at('folder'));
    await mkdir(at('folder.next-0a1b2c3d'));
    await mkdir(at('folder.previous-aabbccdd'));
    expect(await inspectRuntimeFolder(at('folder'))).toEqual({
      name: 'folder',
      blocked: null,
      present: true,
      staged: ['folder.next-0a1b2c3d'],
      parked: ['folder.previous-aabbccdd'],
    });
    expect(await inspectRuntimeFolder(at('link'))).toEqual({
      name: 'link',
      blocked: 'link is a link; the runtime folder must be a real folder',
      present: false,
      staged: [],
      parked: [],
    });
    expect(await inspectRuntimeFolder(at('file'))).toEqual({
      name: 'file',
      blocked: 'file is not a folder; the runtime folder must be a real folder',
      present: false,
      staged: [],
      parked: [],
    });
    expect(await inspectRuntimeFolder(at('nothing'))).toEqual({
      name: 'nothing',
      blocked: null,
      present: false,
      staged: [],
      parked: [],
    });
  });

  describe('what a leftover is asked to do, by what stands in the place of the folder and whether it passes', () => {
    const staged = 'assets.next-0a1b2c3d';
    const parked = 'assets.previous-aabbccdd';
    const around = (over: Partial<RuntimeFolder>): RuntimeFolder => ({
      name: 'assets',
      blocked: null,
      present: true,
      staged: [staged],
      parked: [parked],
      ...over,
    });
    const drop = (entry: string) =>
      `${entry} is left over from a promotion that did not finish: delete it`;
    const keep = (entry: string) =>
      `${entry} is left over from a promotion that did not finish, and assets does not pass the checks: ` +
      'keep it until it does, it may be the only good copy';
    const blocked = 'assets is a link; the runtime folder must be a real folder';
    const another = 'assets.previous-11223344';
    const anotherStaged = 'assets.next-ffeeddcc';
    const several = (...entries: string[]) =>
      `assets is missing and ${entries.length} generations are left next to it (${entries.join(', ')}); ` +
      'only one of them can be assets: rename the one to keep and run assets:check, which then ' +
      'says which of the others are safe to delete';

    it.each<[string, RuntimeFolder, boolean, string[]]>([
      ['a folder that passes: both can go', around({}), true, [drop(staged), drop(parked)]],
      [
        'a folder that does not pass: either may be the only good copy',
        around({}),
        false,
        [keep(staged), keep(parked)],
      ],
      [
        'a link: reported first, both are kept',
        around({ present: false, blocked }),
        false,
        [blocked, keep(staged), keep(parked)],
      ],
      [
        'a missing folder with a staged and a parked generation: which one stays is not for the checker to say',
        around({ present: false }),
        false,
        [several(staged, parked)],
      ],
      [
        'a missing folder with one parked generation: it goes back',
        around({ present: false, staged: [] }),
        false,
        [
          `assets is missing and ${parked} holds the generation it replaced: rename ${parked} back to assets`,
        ],
      ],
      [
        'a missing folder with one staged generation: it is renamed and checked',
        around({ present: false, parked: [] }),
        false,
        [
          `assets is missing and ${staged} holds the generation a promotion was staging: ` +
            `rename ${staged} to assets and run assets:check on it`,
        ],
      ],
      [
        'a missing folder with two staged generations',
        around({ present: false, staged: [staged, anotherStaged], parked: [] }),
        false,
        [several(staged, anotherStaged)],
      ],
      [
        'a missing folder with two parked generations',
        around({ present: false, staged: [], parked: [parked, another] }),
        false,
        [several(parked, another)],
      ],
      [
        'nothing around a missing folder',
        around({ present: false, staged: [], parked: [] }),
        false,
        [],
      ],
      ['nothing around a folder that passes', around({ staged: [], parked: [] }), true, []],
    ])('%s', (_name, folder, valid, expected) => {
      expect(judgeRuntimeFolder(folder, valid)).toEqual(expected);
    });
  });

  it('lists several staged and several parked neighbours, each group in name order, whichever order the disk reports them in', async () => {
    const names = [
      'assets.next-00000000',
      'assets.next-11111111',
      'assets.previous-22222222',
      'assets.previous-33333333',
    ];
    for (const name of [...names].reverse()) await mkdir(at(name));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementationOnce((async (folder: string) =>
      (await actual.readdir(folder)).sort().reverse()) as never);

    expect(await inspectRuntimeFolder(at('assets'))).toEqual({
      name: 'assets',
      blocked: null,
      present: false,
      staged: [names[0], names[1]],
      parked: [names[2], names[3]],
    });
  });
});

describe('a root with ".." in it', () => {
  // The file system reads `hop/..` as the parent of the folder `hop` links to; read as text it is the parent of `hop` itself.
  const spelled = () => `${at('hop')}/../local`;

  beforeEach(async () => {
    await mkdir(at('outer', 'nested'), { recursive: true });
    await symlink(at('outer', 'nested'), at('hop'));
  });

  const assembled = async () => assemble(await build(at('out')), at('out'), at('tree'), null);

  it.each<[string, () => Promise<unknown>]>([
    ['findLeftovers', () => findLeftovers(spelled())],
    ['checkRuntimeFolder', () => checkRuntimeFolder(spelled())],
    ['readManifest', () => readManifest(spelled())],
    [
      'assembleTree, for the tree',
      async () => assemble(await build(at('out')), at('out'), spelled(), null),
    ],
    [
      'assembleTree, for the base',
      async () => assemble(await build(at('out')), at('out'), at('tree'), spelled()),
    ],
    [
      'promoteTree, for the tree',
      async () => promoteTree(spelled(), at('runtime'), await assembled()),
    ],
    [
      'promoteTree, for the runtime folder',
      async () => promoteTree(at('tree'), spelled(), await assembled()),
    ],
  ])(
    'is refused by %s, and nothing is written where either reading would put it',
    async (_name, call) => {
      const refusal = call();
      await expect(refusal).rejects.toBeInstanceOf(ReleaseError);
      await expect(refusal).rejects.toThrow(`${spelled()} has a ".." in it`);

      expect(await exists(at('local'))).toBe(false);
      expect(await exists(at('outer', 'local'))).toBe(false);
    },
  );

  it('is not needed: the same folder spelled without it is judged as it always was (control)', async () => {
    expect(await findLeftovers(at('local'))).toEqual([]);
    expect(await checkRuntimeFolder(at('local'))).toEqual({ findings: [], usable: true });
  });

  it('is not put off by a name that merely holds two dots: only a ".." segment is refused (control)', async () => {
    await mkdir(at('assets..v2'));
    await mkdir(at('assets..v2.next-0a1b2c3d'));
    for (const spelling of [at('assets..v2'), `${at('assets..v2')}/.`]) {
      expect(await findLeftovers(spelling)).toEqual(['assets..v2.next-0a1b2c3d']);
      expect(await checkRuntimeFolder(spelling)).toEqual({
        findings: [
          'assets..v2.next-0a1b2c3d is left over from a promotion that did not finish: delete it',
        ],
        usable: true,
      });
    }
    expect(await readManifest(at('assets..v2'))).toEqual(emptyManifest());
  });
});

describe('a runtime folder that cannot be listed', () => {
  const refusal = 'EACCES: permission denied, scandir';
  /** Listing `folder` fails; every other listing runs as it is. */
  async function refuseToList(folder: string): Promise<void> {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementation((async (target: string, ...rest: unknown[]) => {
      if (target === folder) throw Object.assign(new Error(refusal), { code: 'EACCES' });
      return (actual.readdir as (...args: unknown[]) => unknown)(target, ...rest);
    }) as never);
  }

  it('is a finding for a folder that has no manifest, not an exception', async () => {
    await mkdir(at('assets'));
    await refuseToList(at('assets'));
    expect(await checkRuntimeAssets(at('assets'), checksFor)).toEqual({
      findings: [`the folder cannot be listed (${refusal})`],
    });
  });

  it('is a finding beside the others for a folder that has one', async () => {
    const { pack } = await commitTo(at('assets'), 'characters/test.gltf');
    await rm(at('assets', pack.textures.orm));
    await refuseToList(at('assets'));
    const { findings } = await checkRuntimeAssets(at('assets'), checksFor);
    expect(findings).toContain(`the folder cannot be listed (${refusal})`);
    expect(findings).toContain(`${pack.textures.orm} is in the manifest but missing on disk`);
  });

  it('still judges what the manifest says about itself: a file no pack uses is named next to the listing failure', async () => {
    const { manifest } = await commitTo(at('assets'), 'characters/test.gltf');
    const extra = new TextEncoder().encode('listed, present, used by no pack');
    await writeFile(at('assets', 'characters/extra.bin'), extra);
    const widened = {
      ...manifest,
      files: {
        ...manifest.files,
        'characters/extra.bin': { bytes: extra.length, sha256: sha256Hex(extra) },
      },
    };
    await writeFile(at('assets', 'manifest.json'), serialiseManifest(widened));
    await refuseToList(at('assets'));
    const { findings } = await checkRuntimeAssets(at('assets'), checksFor);
    expect(findings).toContain(`the folder cannot be listed (${refusal})`);
    expect(findings).toContain('characters/extra.bin is not used by any pack');
  });
});

describe('a named pipe in the place of the manifest of a runtime folder', () => {
  beforeEach(async () => {
    await mkdir(at('assets'));
    await makePipe(at('assets', 'manifest.json'));
  });

  it('is refused by readManifest, with the file named, and not waited for', async () => {
    const outcome = await runWatched(at('assets', 'manifest.json'), () =>
      readManifest(at('assets')).then(
        () => 'read it',
        (error: Error) => error.message,
      ),
    );
    expect(outcome).toEqual({
      result: 'manifest.json cannot be read (it is a named pipe, not a regular file)',
      waited: false,
    });
  }, 20_000);

  it('is refused before a build reads the base, as an entry that is not a regular file (control)', async () => {
    const built = await build(at('out'));
    const refused = assemble(built, at('out'), at('tree'), at('assets'));
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow('entries that are not regular files (manifest.json)');
  });
});

// A folder is listed first and its files are copied afterwards. A file that is replaced in between,
// above all by a named pipe, which waits for a writer when it is opened to be copied, is refused by
// name; a build that waits reports nothing.
describe('a file that is replaced after its folder was listed', () => {
  let pipe: string | undefined;
  let fired: boolean;
  beforeEach(() => {
    pipe = undefined;
    fired = false;
  });

  /** Once `folder` has been listed, and only then, `change` runs; the listing is answered as it was. */
  async function onceListed(folder: string, change: () => Promise<unknown>) {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementation((async (target: string, options: never) => {
      const listing = await actual.readdir(target, options);
      if (!fired && String(target) === folder) {
        fired = true;
        await change();
      }
      return listing;
    }) as never);
  }

  async function becomesPipe(file: string) {
    pipe = file;
    await rm(file);
    await makePipe(file);
  }

  async function becomesLink(file: string, target: string) {
    await rm(file);
    await symlink(target, file);
  }

  async function becomesFolder(file: string) {
    await rm(file);
    await mkdir(file);
  }

  /**
   * Opening `file` and looking at it work, but reading it through the open file fails with `failure`;
   * the file itself is untouched. With `closeFailure`, closing it fails as well, after it was closed.
   */
  async function readFails(file: string, failure: Error, closeFailure?: Error) {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation((async (target: string, ...rest: [number]) => {
      const handle = await actual.open(target, ...rest);
      if (target === file) {
        handle.readFile = (async () => {
          throw failure;
        }) as never;
        if (closeFailure) {
          const close = handle.close.bind(handle);
          handle.close = (async () => {
            await close();
            throw closeFailure;
          }) as never;
        }
      }
      return handle;
    }) as never);
  }

  /** Opening `file` and reading it work, but closing it fails with `failure`, after it was closed. */
  async function closeFails(file: string, failure: Error) {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation((async (target: string, ...rest: [number]) => {
      const handle = await actual.open(target, ...rest);
      if (target === file) {
        const close = handle.close.bind(handle);
        handle.close = (async () => {
          await close();
          throw failure;
        }) as never;
      }
      return handle;
    }) as never);
  }

  /** What opening `file` failed with, as the code under test received it. */
  function openRejection(file: string): unknown {
    const { calls, settledResults } = vi.mocked(open).mock;
    const call = calls.findIndex(
      ([target], index) => target === file && settledResults[index]?.type === 'rejected',
    );
    expect(call, `opening ${file} never failed`).toBeGreaterThanOrEqual(0);
    return settledResults[call]?.value;
  }

  /** The `cause` of the error a refusal ends with. */
  const causeOf = (refused: Promise<unknown>) =>
    refused.then(
      () => undefined,
      (error: { cause?: unknown }) => error.cause,
    );

  /** What `action` answered, and whether it had to be freed from waiting for a writer. */
  const watched = (action: () => Promise<unknown>) =>
    runWatched(
      () => pipe,
      () =>
        action().then(
          () => 'done',
          (error: Error) => error.message,
        ),
    );

  it('is refused by name, and not waited for, in a file inherited from the runtime folder', async () => {
    const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const victim = binOf(old.pack);
    await onceListed(at('base', 'characters'), () => becomesPipe(at('base', victim)));

    expect(await watched(() => assemble(built, at('out'), at('tree'), at('base')))).toEqual({
      result: `${victim} cannot be copied (it is a named pipe, not a regular file)`,
      waited: false,
    });
  }, 20_000);

  it('is refused by name, and not waited for, in a file of the checked tree', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    await onceListed(at('tree'), () => becomesPipe(at('tree', 'manifest.json')));

    expect(await watched(() => promoteTree(at('tree'), at('runtime'), assembly))).toEqual({
      result: 'manifest.json cannot be copied (it is a named pipe, not a regular file)',
      waited: false,
    });
    expect(await entries()).toEqual(['out', 'tree']);
  }, 20_000);

  it('is refused by name, and not waited for, in a file of the new pack', async () => {
    const built = await build(at('out'));
    const victim = binOf(built.pack);
    await mkdir(at('tree'));
    await onceListed(at('tree'), () => becomesPipe(at('out', victim)));

    expect(await watched(() => assemble(built, at('out'), at('tree'), null))).toEqual({
      result: `${victim} cannot be copied (it is a named pipe, not a regular file)`,
      waited: false,
    });
  }, 20_000);

  it('is refused by name, with the reason and the error it came from, when it is gone', async () => {
    const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    await onceListed(at('base', 'characters'), () => rm(at('base', binOf(old.pack))));

    const refused = assemble(built, at('out'), at('tree'), at('base'));
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/other\.bin cannot be copied \(ENOENT/);
    await expect(refused).rejects.toMatchObject({ cause: { code: 'ENOENT' } });
    expect(await causeOf(refused)).toBe(openRejection(at('base', binOf(old.pack))));
  });

  // A folder in the place of a listed file is no file to copy: it is refused with what reading it
  // failed with, and never copied as an empty file.
  it('is refused by name, with the reason and the error it came from, when a folder has taken its place', async () => {
    const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const victim = binOf(old.pack);
    await onceListed(at('base', 'characters'), () => becomesFolder(at('base', victim)));

    const refused = assemble(built, at('out'), at('tree'), at('base'));
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/other\.bin cannot be copied \(EISDIR/);
    await expect(refused).rejects.toMatchObject({ cause: { code: 'EISDIR' } });
    expect(await exists(at('tree', victim))).toBe(false);
  });

  // What the read through the open file fails with is what the copy is refused with: the name is
  // not read instead (it still names a file here), nothing is copied for it, and a file that cannot
  // be read is never copied as an empty one.
  it.each(['ENOENT', 'EACCES', 'EIO'])(
    'is refused by name, with the reason and the error it came from, when it cannot be read once it is open (%s)',
    async (code) => {
      const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
      const built = await build(at('out'));
      const victim = binOf(old.pack);
      const failure = Object.assign(new Error(`${code}: the read failed`), { code });
      await readFails(at('base', victim), failure);

      const refused = assemble(built, at('out'), at('tree'), at('base'));
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      await expect(refused).rejects.toThrow(
        new RegExp(`^characters/other\\.bin cannot be copied \\(${code}`),
      );
      expect(await causeOf(refused)).toBe(failure);
      expect(await exists(at('tree', victim))).toBe(false);
    },
  );

  // A close that fails after a read that failed is not hidden either: the file is closed in a
  // `finally`, so the error of the close is the one the copy is refused with (as after a read that
  // worked), and the error of the read is not.
  it('is refused with the error of the close when the read through the open file and then the close fail', async () => {
    const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const victim = binOf(old.pack);
    const readFailure = Object.assign(new Error('EACCES: the read failed'), { code: 'EACCES' });
    const closeFailure = Object.assign(new Error('EIO: the close failed'), { code: 'EIO' });
    await readFails(at('base', victim), readFailure, closeFailure);

    const refused = assemble(built, at('out'), at('tree'), at('base'));
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/other\.bin cannot be copied \(EIO/);
    expect(await causeOf(refused)).toBe(closeFailure);
    expect(await exists(at('tree', victim))).toBe(false);
  });

  // The file is closed in a `finally`, so a close that fails after a read that worked is refused
  // too: the bytes that were read are not copied, and the error of the close is the cause.
  it('is refused with the error of the close when the read through the open file worked and the close fails', async () => {
    const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const victim = binOf(old.pack);
    const closeFailure = Object.assign(new Error('EIO: the close failed'), { code: 'EIO' });
    await closeFails(at('base', victim), closeFailure);

    const refused = assemble(built, at('out'), at('tree'), at('base'));
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/other\.bin cannot be copied \(EIO/);
    expect(await causeOf(refused)).toBe(closeFailure);
    expect(await exists(at('tree', victim))).toBe(false);
  });

  // A link that took the place of a listed file is refused whatever it points at: what the copy
  // would read is not the file that was listed, and the bytes at the end of a link are not looked at.
  it('is refused by name, and never followed, in a file inherited from the runtime folder', async () => {
    const old = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const victim = binOf(old.pack);
    await writeFile(at('outside.bin'), 'bytes of a file outside the runtime folder');
    await onceListed(at('base', 'characters'), () =>
      becomesLink(at('base', victim), at('outside.bin')),
    );

    const refused = assemble(built, at('out'), at('tree'), at('base'));
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/other\.bin cannot be copied \(ELOOP/);
    await expect(refused).rejects.toMatchObject({ cause: { code: 'ELOOP' } });
    expect(await causeOf(refused)).toBe(openRejection(at('base', victim)));
    expect(await exists(at('tree', victim))).toBe(false);
  });

  it('is refused by name, and never followed, in a file of the checked tree, even when the link leads to the same bytes', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    const victim = binOf(built.pack);
    await writeFile(at('outside.bin'), await readFile(at('tree', victim)));
    await onceListed(at('tree', 'characters'), () =>
      becomesLink(at('tree', victim), at('outside.bin')),
    );

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/test\.bin cannot be copied \(ELOOP/);
    await expect(refused).rejects.toMatchObject({ cause: { code: 'ELOOP' } });
    expect(await causeOf(refused)).toBe(openRejection(at('tree', victim)));
    expect(await entries()).toEqual(['out', 'outside.bin', 'tree']);
  });

  it('is refused by name, and never followed, in a file of the new pack', async () => {
    const built = await build(at('out'));
    const victim = binOf(built.pack);
    await mkdir(at('tree'));
    await writeFile(at('outside.bin'), 'bytes of a file outside the build folder');
    await onceListed(at('tree'), () => becomesLink(at('out', victim), at('outside.bin')));

    const refused = assemble(built, at('out'), at('tree'), null);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(/^characters\/test\.bin cannot be copied \(ELOOP/);
    await expect(refused).rejects.toMatchObject({ cause: { code: 'ELOOP' } });
    expect(await causeOf(refused)).toBe(openRejection(at('out', victim)));
    expect(await exists(at('tree', victim))).toBe(false);
  });

  // The copy makes a new file and writes through nothing that is there, a link included.
  it('never writes through a link that appeared in the tree after it was found empty', async () => {
    await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    await mkdir(at('tree'));
    await writeFile(at('outside.json'), 'not the manifest');
    await onceListed(at('tree'), () => symlink(at('outside.json'), at('tree', 'manifest.json')));

    await expect(assemble(built, at('out'), at('tree'), at('base'))).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(at('outside.json'), 'utf8')).toBe('not the manifest');
  });
});

describe('assembleTree', () => {
  it('lays out a new pack and nothing else, byte for byte, leaving the build folder alone', async () => {
    const built = await build(at('out'));
    await writeFile(at('out', 'notes.txt'), 'left over by the build');
    const before = await snapshot(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), null);

    const tree = await snapshot(at('tree'));
    expect(Object.keys(tree)).toEqual(namesOf(built.pack));
    expect(Object.keys(tree)).toHaveLength(7);
    for (const file of filesOf(built.pack)) expect(tree[file]).toBe(before[file]);
    expect(await snapshot(at('out'))).toEqual(before);
    expect(assembly.obsolete).toEqual([]);
    expect(assembly.described.key).toBe('characters/test.gltf');
    expect(Object.keys(assembly.manifest.packs)).toEqual(['characters/test.gltf']);
    expect(assembly.manifest.packs['characters/test.gltf']?.target).toBe('tiny');
    expect(await readManifest(at('tree'))).toEqual(assembly.manifest);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('keeps everything the base holds and adds the new pack', async () => {
    const other = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('base'));
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    const tree = await snapshot(at('tree'));
    expect(Object.keys(tree)).toEqual(namesOf(other.pack, built.pack));
    expect(Object.keys(assembly.manifest.textures)).toHaveLength(5);
    expect(Object.keys(assembly.manifest.packs)).toEqual([
      'characters/other.gltf',
      'characters/test.gltf',
    ]);
    expect(assembly.obsolete).toEqual([]);
    for (const file of filesOf(other.pack)) expect(tree[file]).toBe(before[file]);
    expect(await snapshot(at('base'))).toEqual(before);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('copies an empty file and a large file of the base byte for byte', async () => {
    await mkdir(at('base'));
    const large = Buffer.alloc(3 * 1024 * 1024 + 5);
    for (let index = 0; index < large.length; index++)
      large[index] = (index * 31 + (index >> 10)) & 255;
    await writeFile(at('base', 'empty.bin'), '');
    await writeFile(at('base', 'large.bin'), large);
    const built = await build(at('out'));

    await assemble(built, at('out'), at('tree'), at('base'));

    expect((await readFile(at('tree', 'empty.bin'))).length).toBe(0);
    const copy = await readFile(at('tree', 'large.bin'));
    expect(copy.length).toBe(large.length);
    expect(sha256Hex(copy)).toBe(sha256Hex(large));
  });

  it('stores a texture that two packs share once', async () => {
    await commitTo(at('base'), 'characters/other.gltf');
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(Object.keys(assembly.manifest.textures)).toEqual(
      Object.values(built.pack.textures).sort(),
    );
    expect(Object.keys(assembly.manifest.files)).toHaveLength(8);
    expect(Object.keys(await snapshot(at('tree')))).toHaveLength(9);
  });

  it('replaces a pack it already holds: files only the old version used go, files another pack uses stay', async () => {
    const old = await commitTo(at('base'), 'characters/test.gltf', {
      baseColor: { salt: 99 },
      normal: { salt: 98 },
    });
    const other = await commitTo(at('base'), 'characters/other.gltf', {}, old.manifest);
    const before = await snapshot(at('base'));
    const built = await build(at('out'));
    const out = await snapshot(at('out'));
    const retired = [old.pack.textures.baseColor, old.pack.textures.normal].sort();
    for (const file of retired) expect(Object.keys(before)).toContain(file);

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(assembly.obsolete).toEqual(retired);
    const tree = await snapshot(at('tree'));
    expect(Object.keys(tree)).toEqual(namesOf(built.pack, other.pack));
    for (const file of retired) {
      expect(Object.keys(tree)).not.toContain(file);
      expect(Object.keys(assembly.manifest.files)).not.toContain(file);
    }
    expect(tree['characters/test.gltf']).toBe(out['characters/test.gltf']);
    expect(tree['characters/test.gltf']).not.toBe(before['characters/test.gltf']);
    expect(await snapshot(at('base'))).toEqual(before);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('treats a base folder that does not exist yet like no base', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('not-there-yet'));
    expect(Object.keys(await snapshot(at('tree')))).toEqual(namesOf(built.pack));
    expect(assembly.obsolete).toEqual([]);
  });

  it('never deletes what it does not know: a stray file of the base reaches the tree, where the check names it', async () => {
    await mkdir(at('base'));
    await writeFile(at('base', 'stray.txt'), 'someone left this here');
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(Object.keys(await snapshot(at('tree')))).toEqual(
      ['stray.txt', ...namesOf(built.pack)].sort(),
    );
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([
      'stray.txt is on disk but not in the manifest (stray file)',
    ]);
  });

  it('is not stopped by an obsolete file that is already gone from the base', async () => {
    const old = await commitTo(at('base'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    await rm(at('base', old.pack.textures.baseColor));
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(assembly.obsolete).toEqual([old.pack.textures.baseColor]);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('gives the same tree when the same pack is assembled again on top of its own result', async () => {
    const built = await build(at('out'));
    const first = await assemble(built, at('out'), at('first'), null);
    const second = await assemble(built, at('out'), at('second'), at('first'));
    expect(second.obsolete).toEqual([]);
    expect(second.manifest).toEqual(first.manifest);
    expect(await snapshot(at('second'))).toEqual(await snapshot(at('first')));
  });

  it('records the hash of the base manifest as it read it, and null when there was none', async () => {
    await commitTo(at('base'), 'characters/other.gltf');
    await mkdir(at('bare'));
    const built = await build(at('out'));
    const manifest = new Uint8Array(await readFile(at('base', 'manifest.json')));

    expect((await assemble(built, at('out'), at('t1'), at('base'))).baseSha256).toBe(
      sha256Hex(manifest),
    );
    expect((await assemble(built, at('out'), at('t2'), null)).baseSha256).toBeNull();
    expect((await assemble(built, at('out'), at('t3'), at('bare'))).baseSha256).toBeNull();
    expect((await assemble(built, at('out'), at('t4'), at('not-there'))).baseSha256).toBeNull();
  });

  it('records the files of the base as it read them: none for a base that was not there, an empty list for an empty folder', async () => {
    const other = await commitTo(at('base'), 'characters/other.gltf');
    await mkdir(at('bare'));
    const built = await build(at('out'));

    expect((await assemble(built, at('out'), at('t1'), at('base'))).baseFiles).toEqual(
      namesOf(other.pack),
    );
    expect((await assemble(built, at('out'), at('t2'), at('bare'))).baseFiles).toEqual([]);
    expect((await assemble(built, at('out'), at('t3'), null)).baseFiles).toBeNull();
    expect((await assemble(built, at('out'), at('t4'), at('not-there'))).baseFiles).toBeNull();
  });

  describe('writes only into a folder it creates or one that is empty', () => {
    async function refusal(tree: string) {
      await commitTo(at('base'), 'characters/other.gltf');
      const built = await build(at('out'));
      const refused = assemble(built, at('out'), tree, at('base'));
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      return refused.catch((error: Error) => error.message);
    }

    it('a tree folder that already holds a link to a file: nothing is written through it', async () => {
      await mkdir(at('outside'));
      await writeFile(at('outside', 'other.bin'), 'sentinel');
      await mkdir(at('tree', 'characters'), { recursive: true });
      await symlink(at('outside', 'other.bin'), at('tree', 'characters/other.bin'));

      expect(await refusal(at('tree'))).toBe(
        `${at('tree')} is not empty (characters); the tree must be a new, empty folder`,
      );

      expect(await readFile(at('outside', 'other.bin'), 'utf8')).toBe('sentinel');
    });

    it('a tree folder that already holds a link to a folder: the pack is not written through it', async () => {
      await mkdir(at('outside'));
      await mkdir(at('tree'));
      await symlink(at('outside'), at('tree', 'characters'));

      expect(await refusal(at('tree'))).toBe(
        `${at('tree')} is not empty (characters); the tree must be a new, empty folder`,
      );

      expect(await readdir(at('outside'))).toEqual([]);
    });

    it('a tree that is itself a link: nothing is written through it', async () => {
      await mkdir(at('outside'));
      await symlink(at('outside'), at('tree'));

      expect(await refusal(at('tree'))).toBe(
        `${at('tree')} is a link; the tree must be a new, empty folder`,
      );

      expect(await readdir(at('outside'))).toEqual([]);
    });

    it.each(['/', '/.', '//'])(
      'a tree that is a link, spelled with %j at the end: lstat would follow it, so nothing may be written',
      async (ending) => {
        await mkdir(at('outside'));
        await symlink(at('outside'), at('tree'));

        expect(await refusal(at('tree') + ending)).toBe(
          `${at('tree')} is a link; the tree must be a new, empty folder`,
        );

        expect(await readdir(at('outside'))).toEqual([]);
      },
    );

    it('a tree that is a file', async () => {
      await writeFile(at('tree'), 'not a folder');

      expect(await refusal(at('tree'))).toBe(
        `${at('tree')} is not a folder; the tree must be a new, empty folder`,
      );

      expect(await readFile(at('tree'), 'utf8')).toBe('not a folder');
    });

    it('an empty folder is fine (false-positive control)', async () => {
      await commitTo(at('base'), 'characters/other.gltf');
      await mkdir(at('tree'));
      const built = await build(at('out'));

      const assembly = await assemble(built, at('out'), at('tree'), at('base'));

      expect(Object.keys(await snapshot(at('tree')))).toEqual(
        [...Object.keys(assembly.manifest.files), 'manifest.json'].sort(),
      );
    });
  });

  describe('refuses what is not plainly a file or a folder, before it writes anything', () => {
    /** A base with a manifest, and `outside`, which holds the file the new pack would overwrite through a link. */
    async function baseWith(make: (base: string, outside: string) => Promise<void>) {
      await mkdir(at('outside'));
      await writeFile(at('outside', 'test.gltf'), 'sentinel');
      await mkdir(at('base'));
      await writeFile(at('base', 'manifest.json'), serialiseManifest(emptyManifest()));
      await make(at('base'), at('outside'));
    }

    async function refusal(base: string) {
      const built = await build(at('out'));
      const refused = assemble(built, at('out'), at('tree'), base);
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      return refused.catch((error: Error) => error.message);
    }

    const untouched = async () => {
      expect(await readFile(at('outside', 'test.gltf'), 'utf8')).toBe('sentinel');
      expect(await exists(at('tree'))).toBe(false);
    };

    it('a folder that is a link: nothing is written, not even through it', async () => {
      await baseWith((base, outside) => symlink(outside, path.join(base, 'characters')));
      expect(await refusal(at('base'))).toBe(
        `${at('base')} holds 1 entries that are not regular files (characters); remove them and build again`,
      );
      await untouched();
    });

    it.each([
      ['a file', () => at('outside', 'test.gltf')],
      ['nothing at all', () => at('outside', 'not-there')],
    ])('a link to %s', async (_what, target) => {
      await baseWith(async (base) => {
        await mkdir(path.join(base, 'characters'));
        await symlink(target(), path.join(base, 'characters/test.gltf'));
      });
      expect(await refusal(at('base'))).toContain('(characters/test.gltf)');
      await untouched();
    });

    it('names the first five of many and counts them all', async () => {
      await baseWith(async (base, outside) => {
        for (const name of ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7']) {
          await symlink(outside, path.join(base, name));
        }
      });
      expect(await refusal(at('base'))).toBe(
        `${at('base')} holds 7 entries that are not regular files (l1, l2, l3, l4, l5, ...); remove them and build again`,
      );
    });

    it('a base folder that is itself a link', async () => {
      await baseWith(async (base) => {
        await symlink(base, at('linked-base'));
      });
      expect(await refusal(at('linked-base'))).toBe(
        `${at('linked-base')} is a link; the runtime folder must be a real folder`,
      );
      await untouched();
    });

    it.each(['/', '/.', '//'])(
      'a base folder that is a link, spelled with %j at the end',
      async (ending) => {
        await baseWith(async (base) => {
          await symlink(base, at('linked-base'));
        });
        expect(await refusal(at('linked-base') + ending)).toBe(
          `${at('linked-base')} is a link; the runtime folder must be a real folder`,
        );
        await untouched();
      },
    );

    it('a base that is a file', async () => {
      await baseWith(async () => writeFile(at('file-base'), 'not a folder'));
      expect(await refusal(at('file-base'))).toBe(
        `${at('file-base')} is not a folder; the runtime folder must be a real folder`,
      );
      await untouched();
    });
  });
});

describe('promoteTree', () => {
  it('creates the runtime folder on a first promotion and leaves it identical to the checked tree', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);

    await promoteTree(at('tree'), at('public', 'assets'), assembly);

    const runtime = await snapshot(at('public', 'assets'));
    expect(Object.keys(runtime)).toHaveLength(7);
    expect(runtime).toEqual(await snapshot(at('tree')));
    expect(await readManifest(at('public', 'assets'))).toEqual(assembly.manifest);
    expect(await readdir(at('public'))).toEqual(['assets']);
    expect(renamed()).toEqual([['assets.next-TOKEN', 'assets']]);
  });

  it('adds the new pack to what the runtime folder holds and removes what the new version no longer uses', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', {
      baseColor: { salt: 99 },
      normal: { salt: 98 },
    });
    const other = await commitTo(at('runtime'), 'characters/other.gltf', {}, old.manifest);
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

    await promoteTree(at('tree'), at('runtime'), assembly);

    const runtime = await snapshot(at('runtime'));
    expect(runtime).toEqual(await snapshot(at('tree')));
    expect(Object.keys(runtime)).toEqual(namesOf(built.pack, other.pack));
    for (const file of [old.pack.textures.baseColor, old.pack.textures.normal]) {
      expect(Object.keys(before)).toContain(file);
      expect(Object.keys(runtime)).not.toContain(file);
    }
    expect(runtime['characters/other.gltf']).toBe(before['characters/other.gltf']);
    expect(await verifyFiles(at('runtime'), assembly.manifest)).toEqual([]);
  });

  it('leaves the runtime folder exactly as it was when a file of the checked tree is missing', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const files = Object.keys(assembly.described.files);
    const last = files[files.length - 1];
    expect(last).toMatch(/^tex\/[0-9a-f]{16}\.ktx2$/);
    await rm(at('tree', last ?? ''));

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(`${last} is in the manifest but missing on disk`);

    expect(await snapshot(at('runtime'))).toEqual(before);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
    expect(renamed()).toEqual([]);
  });

  it('leaves nothing next to the runtime folder once it is done', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

    await promoteTree(at('tree'), at('runtime'), assembly);

    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
    expect(renamed()).toEqual([
      ['runtime', 'runtime.previous-TOKEN'],
      ['runtime.next-TOKEN', 'runtime'],
    ]);
  });

  it('keeps the old generation byte for byte when it cannot move the new one into place, and reports why', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const failure = new Error('the disk said no');
    await scriptRenames('real', failure);

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toBe(failure);

    expect(await snapshot(at('runtime'))).toEqual(before);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
    expect(renamed()).toEqual([
      ['runtime', 'runtime.previous-TOKEN'],
      ['runtime.next-TOKEN', 'runtime'],
      ['runtime.previous-TOKEN', 'runtime'],
    ]);
  });

  it('says where the old generation is when it cannot be put back either', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await scriptRenames('real', new Error('no space'), 'not an Error object');

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    const [previous] = await findLeftovers(at('runtime'));
    expect(previous).toMatch(/^runtime\.previous-[0-9a-f]{8}$/);
    await expect(refused).rejects.toThrow(
      `could not move the new runtime folder into place (no space) and could not put the old one back: ` +
        `it is at ${at(previous ?? '')} (not an Error object); move it back to ${at('runtime')}`,
    );

    expect(await snapshot(at(previous ?? ''))).toEqual(before);
    expect(await exists(at('runtime'))).toBe(false);
    expect(await entries()).toEqual(['out', previous, 'tree']);
  });

  it('moves nothing when the first rename fails', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const failure = new Error('busy');
    await scriptRenames(failure);

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toBe(failure);

    expect(await snapshot(at('runtime'))).toEqual(before);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
    expect(renamed()).toEqual([['runtime', 'runtime.previous-TOKEN']]);
  });

  it('has nothing to put back when the first promotion fails, and does not try', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    const failure = new Error('busy');
    await scriptRenames(failure);

    await expect(promoteTree(at('tree'), at('public', 'assets'), assembly)).rejects.toBe(failure);

    expect(await readdir(at('public'))).toEqual([]);
    expect(renamed()).toEqual([['assets.next-TOKEN', 'assets']]);
  });

  /** Two builds from the same runtime folder, each with its own tree, ready to promote. */
  async function twoBuilds() {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const first = await build(at('out-a'), 'characters/a.gltf');
    const second = await build(at('out-b'), 'characters/b.gltf');
    return {
      a: await assemble(first, at('out-a'), at('tree-a'), at('runtime')),
      b: await assemble(second, at('out-b'), at('tree-b'), at('runtime')),
    };
  }

  const changedWhile = (detail: string) =>
    `the runtime folder changed while this build ran (${detail}); build again`;

  it('refuses to replace a runtime folder whose files changed since the build read it, puts it back and says what changed', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await commitTo(at('runtime'), 'characters/other.gltf', {}, old.manifest);
    const after = await snapshot(at('runtime'));
    const added = Object.keys(after).filter((file) => !(file in before));

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      changedWhile(`its files changed: added ${added.join(', ')}`),
    );

    expect(await snapshot(at('runtime'))).toEqual(after);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
    expect(renamed()).toEqual([
      ['runtime', 'runtime.previous-TOKEN'],
      ['runtime.previous-TOKEN', 'runtime'],
    ]);
  });

  it('names what was added and what was removed, five names at most of each', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await rm(at('runtime', 'characters/test.bin'));
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await writeFile(at('runtime', name), 'x');

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('its files changed: added a, b, c, d, e, ...; removed characters/test.bin'),
    );
  });

  it('refuses a runtime folder with the same files and another manifest', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await writeFile(at('runtime', 'manifest.json'), serialiseManifest(emptyManifest()));
    const after = await snapshot(at('runtime'));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('its manifest changed'),
    );

    expect(await snapshot(at('runtime'))).toEqual(after);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
  });

  it('never deletes a file that was added to the runtime folder after the build read it', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await writeFile(at('runtime', 'notes.txt'), 'keep me');

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('its files changed: added notes.txt'),
    );

    expect(await readFile(at('runtime', 'notes.txt'), 'utf8')).toBe('keep me');
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
  });

  it('refuses the same way when the runtime folder appeared after the build found none, and keeps what is in it', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const other = await commitTo(at('runtime'), 'characters/other.gltf');

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('it did not exist when the build started'),
    );

    expect(Object.keys(await snapshot(at('runtime')))).toEqual(namesOf(other.pack));
    expect(renamed()).toEqual([]);
  });

  it('does not delete a lone file in a runtime folder that appeared after the build found none', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await mkdir(at('runtime'));
    await writeFile(at('runtime', 'notes.txt'), 'keep me');

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('it did not exist when the build started'),
    );

    expect(await readFile(at('runtime', 'notes.txt'), 'utf8')).toBe('keep me');
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
  });

  it('refuses the same way when the runtime folder was removed after the build read it', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await rm(at('runtime'), { recursive: true });

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('it was removed'),
    );

    expect(await exists(at('runtime'))).toBe(false);
    expect(await entries()).toEqual(['out', 'tree']);
  });

  it('refuses a runtime folder that is removed between the check and the swap', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename).mockImplementationOnce((async (from: string, to: string) => {
      await rm(from, { recursive: true });
      return actual.rename(from, to);
    }) as never);

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('it was removed'),
    );

    expect(await entries()).toEqual(['out', 'tree']);
  });

  it('refuses a runtime folder that is swapped for a link to a copy of it between the check and the swap', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await cp(at('runtime'), at('copy'), { recursive: true });
    const copied = await snapshot(at('copy'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename).mockImplementationOnce((async (from: string, to: string) => {
      await rm(from, { recursive: true });
      await symlink(at('copy'), from);
      return actual.rename(from, to);
    }) as never);

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(changedWhile('it is not a real folder now'));

    expect((await lstat(at('runtime'))).isSymbolicLink()).toBe(true);
    expect(await snapshot(at('copy'))).toEqual(copied);
    expect(await entries()).toEqual(['copy', 'out', 'runtime', 'tree']);
  });

  it('refuses to replace a generation that another promotion installed after this one checked the folder', async () => {
    const { b } = await twoBuilds();
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    // Another promotion finished between this one's check of the folder and its take of it. A second
    // promotion that started while this one was staging would be stopped by the leftover check, so
    // the generation a finished promotion of A leaves (A's tree) is put there directly.
    vi.mocked(rename).mockImplementationOnce((async (from: string, to: string) => {
      await rm(from, { recursive: true });
      await cp(at('tree-a'), from, { recursive: true });
      return actual.rename(from, to);
    }) as never);

    const refused = promoteTree(at('tree-b'), at('runtime'), b);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      /^the runtime folder changed while this build ran \(its files changed: added characters\/a\.bin, characters\/a\.gltf, tex\/[0-9a-f]{16}\.ktx2\); build again$/,
    );

    expect(await snapshot(at('runtime'))).toEqual(await snapshot(at('tree-a')));
    expect(await findLeftovers(at('runtime'))).toEqual([]);
  });

  it('lets exactly one of two promotions started from the same runtime folder win', async () => {
    const { a, b } = await twoBuilds();

    const results = await Promise.allSettled([
      promoteTree(at('tree-a'), at('runtime'), a),
      promoteTree(at('tree-b'), at('runtime'), b),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = results[0]?.status === 'fulfilled' ? 'tree-a' : 'tree-b';
    expect(await snapshot(at('runtime'))).toEqual(await snapshot(at(winner)));
    expect(await findLeftovers(at('runtime'))).toEqual([]);
    const lost = results.find((result) => result.status === 'rejected');
    expect(lost?.status === 'rejected' && lost.reason).toBeInstanceOf(ReleaseError);
  });

  it('fails cleanly when another promotion installed the first runtime folder before this one did', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename).mockImplementationOnce((async (from: string, to: string) => {
      await mkdir(to);
      await writeFile(path.join(to, 'theirs.txt'), 'theirs');
      return actual.rename(from, to);
    }) as never);

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(changedWhile('another promotion installed one first'));

    expect(await readFile(at('runtime', 'theirs.txt'), 'utf8')).toBe('theirs');
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
  });

  it.each(['ENOTEMPTY', 'EEXIST'])(
    'reads %s from the last rename of a first promotion as another promotion having installed the folder',
    async (code) => {
      const built = await build(at('out'));
      const assembly = await assemble(built, at('out'), at('tree'), null);
      await scriptRenames(Object.assign(new Error(`${code}: the folder is there`), { code }));

      const refused = promoteTree(at('tree'), at('runtime'), assembly);
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      await expect(refused).rejects.toThrow(changedWhile('another promotion installed one first'));

      expect(await entries()).toEqual(['out', 'tree']);
    },
  );

  it('puts the generation back when it cannot be read once it was taken', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementation(((target: unknown, options: unknown) =>
      String(target).includes('.previous-')
        ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
        : actual.readdir(target as string, options as never)) as never);

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      changedWhile('it could not be read (EACCES: permission denied)'),
    );

    expect(await snapshot(at('runtime'))).toEqual(before);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
  });

  it('never follows a manifest that was replaced by a link after the build read the folder', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await writeFile(at('elsewhere.json'), await readFile(at('runtime', 'manifest.json')));
    await rm(at('runtime', 'manifest.json'));
    await symlink(at('elsewhere.json'), at('runtime', 'manifest.json'));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile('it now holds entries that are not regular files: manifest.json'),
    );

    expect((await lstat(at('runtime', 'manifest.json'))).isSymbolicLink()).toBe(true);
    expect(await entries()).toEqual(['elsewhere.json', 'out', 'runtime', 'tree']);
  });

  it('says where the old generation is when it changed and cannot be put back either', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await writeFile(at('runtime', 'notes.txt'), 'keep me');
    const before = await snapshot(at('runtime'));
    await scriptRenames('real', new Error('no space'));

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    const [previous] = await findLeftovers(at('runtime'));
    expect(previous).toMatch(/^runtime\.previous-[0-9a-f]{8}$/);
    await expect(refused).rejects.toThrow(
      'the runtime folder changed while this build ran (its files changed: added notes.txt), and the ' +
        `old generation could not be put back: it is at ${at(previous ?? '')} (no space); move it back to ${at('runtime')}`,
    );

    expect(await snapshot(at(previous ?? ''))).toEqual(before);
    expect(await exists(at('runtime'))).toBe(false);
  });

  it('refuses a tree that is itself a link, and stages nothing', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('real-tree'), null);
    await symlink(at('real-tree'), at('tree'));

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      `${at('tree')} is a link; the tree must be a real folder`,
    );

    expect(await entries()).toEqual(['out', 'real-tree', 'tree']);
    expect(renamed()).toEqual([]);
  });

  it.each(['/', '/.'])(
    'refuses a tree that is a link, spelled with %j at the end, and stages nothing',
    async (ending) => {
      const built = await build(at('out'));
      const assembly = await assemble(built, at('out'), at('real-tree'), null);
      await symlink(at('real-tree'), at('tree'));
      const before = await snapshot(at('real-tree'));

      const refused = promoteTree(at('tree') + ending, at('runtime'), assembly);
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      await expect(refused).rejects.toThrow(
        `${at('tree')} is a link; the tree must be a real folder`,
      );

      expect(await entries()).toEqual(['out', 'real-tree', 'tree']);
      expect(await snapshot(at('real-tree'))).toEqual(before);
      expect(renamed()).toEqual([]);
    },
  );

  it.each(['/', '/.'])(
    'refuses a runtime folder that is a link, spelled with %j at the end, and writes nothing through it',
    async (ending) => {
      const built = await build(at('out'));
      const assembly = await assemble(built, at('out'), at('tree'), null);
      await mkdir(at('real'));
      await symlink(at('real'), at('runtime'));

      const refused = promoteTree(at('tree'), at('runtime') + ending, assembly);
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      await expect(refused).rejects.toThrow(
        `${at('runtime')} is a link; the runtime folder must be a real folder`,
      );

      expect(await readdir(at('real'))).toEqual([]);
      expect(await entries()).toEqual(['out', 'real', 'runtime', 'tree']);
      expect(renamed()).toEqual([]);
    },
  );

  it('lets roots below a linked folder through, whichever way they are spelled: only the root itself may not be a link', async () => {
    await mkdir(at('real-parent'));
    await symlink(at('real-parent'), at('linked-parent'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('linked-parent', 'tree') + '/', null);

    await promoteTree(
      at('linked-parent', 'tree') + '/.',
      at('linked-parent', 'runtime') + '/',
      assembly,
    );

    expect(await snapshot(at('real-parent', 'runtime'))).toEqual(
      await snapshot(at('real-parent', 'tree')),
    );
    expect(await readdir(at('real-parent'))).toEqual(['runtime', 'tree']);
  });

  it('refuses a tree that is not there', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    await rm(at('tree'), { recursive: true });

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      `${at('tree')} does not exist; there is nothing to promote`,
    );
  });

  it('never writes into a live file: a hard link to one keeps its old bytes', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    await link(at('runtime', old.pack.gltf), at('alias.gltf'));
    const oldBytes = new Uint8Array(await readFile(at('alias.gltf')));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

    await promoteTree(at('tree'), at('runtime'), assembly);

    expect(new Uint8Array(await readFile(at('alias.gltf')))).toEqual(oldBytes);
    const promoted = new Uint8Array(await readFile(at('runtime', built.pack.gltf)));
    expect(promoted).not.toEqual(oldBytes);
    expect(sha256Hex(promoted)).toBe(assembly.manifest.files[built.pack.gltf]?.sha256);
  });

  it.each([
    [
      'a link',
      async () => {
        await mkdir(at('real'));
        await symlink(at('real'), at('runtime'));
      },
      'is a link',
    ],
    ['a file', () => writeFile(at('runtime'), 'not a folder'), 'is not a folder'],
  ])('refuses a runtime folder that is %s, and touches nothing', async (_what, make, text) => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    await make();
    const before = await entries();

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      `${at('runtime')} ${text}; the runtime folder must be a real folder`,
    );

    expect(await entries()).toEqual(before);
    expect(renamed()).toEqual([]);
  });

  it.each(['next', 'previous'])(
    'refuses to start while a %s generation of an earlier promotion is left next to the runtime folder',
    async (kind) => {
      await commitTo(at('runtime'), 'characters/other.gltf');
      await mkdir(at(`runtime.${kind}-0a1b2c3d`));
      const before = await snapshot(at('runtime'));
      const built = await build(at('out'));
      const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

      const refused = promoteTree(at('tree'), at('runtime'), assembly);
      await expect(refused).rejects.toBeInstanceOf(ReleaseError);
      await expect(refused).rejects.toThrow(
        `an earlier promotion did not finish (runtime.${kind}-0a1b2c3d next to ${at('runtime')}); ` +
          'run assets:check, then delete it or move it back, and build again',
      );

      expect(await snapshot(at('runtime'))).toEqual(before);
      expect(await exists(at(`runtime.${kind}-0a1b2c3d`))).toBe(true);
      expect(renamed()).toEqual([]);
    },
  );

  it('names the first five of several leftovers and says there are more', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    for (let index = 0; index < 6; index++) await mkdir(at(`runtime.next-0000000${index}`));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      'an earlier promotion did not finish (runtime.next-00000000, runtime.next-00000001, ' +
        `runtime.next-00000002, runtime.next-00000003, runtime.next-00000004, ... next to ${at('runtime')})`,
    );
  });

  it('refuses a tree that holds a link, before it stages anything', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    await symlink(at('out'), at('tree', 'alias'));

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      'the tree holds entries that are not regular files (alias)',
    );

    expect(await entries()).toEqual(['out', 'tree']);
  });

  it('refuses a copy that does not match the manifest it was checked with, and changes nothing', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await writeFile(at('tree', 'characters/test.bin'), new Uint8Array(3));

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    await expect(refused).rejects.toThrow(
      'the copy of the checked tree does not match its manifest: ' +
        'characters/test.bin is 3 bytes, the manifest says 3600; ' +
        'characters/test.bin does not match its manifest hash',
    );

    expect(await snapshot(at('runtime'))).toEqual(before);
    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
    expect(renamed()).toEqual([]);
  });

  it('refuses a manifest that is not the one the tree was checked with', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    await writeFile(at('tree', 'manifest.json'), serialiseManifest(emptyManifest()));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      'the copy of the checked tree does not match its manifest: ' +
        'manifest.json is not the manifest the tree was checked with',
    );

    expect(await entries()).toEqual(['out', 'tree']);
  });

  // The staged manifest is compared byte for byte; a difference of one byte anywhere is a difference.
  it.each<[string, (text: string) => string]>([
    ['its first byte', (text) => ` ${text.slice(1)}`],
    ['its last byte', (text) => `${text.slice(0, -1)} `],
    ['one byte more at the end', (text) => `${text} `],
    ['one byte less at the end', (text) => text.slice(0, -1)],
    ['a byte order mark in front', (text) => `\uFEFF${text}`],
  ])('refuses a staged manifest that differs from the checked one by %s', async (_what, damage) => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);
    await writeFile(at('tree', 'manifest.json'), damage(serialiseManifest(assembly.manifest)));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      'the copy of the checked tree does not match its manifest: ' +
        'manifest.json is not the manifest the tree was checked with',
    );

    expect(await entries()).toEqual(['out', 'tree']);
  });

  // The staged folder is the tool's own, so what follows is a replacement from outside between two of
  // its steps; the promotion must report it, not wait for a writer that never comes.
  describe('a staged manifest that is replaced while the copy is checked', () => {
    let staged: string | undefined;
    beforeEach(() => {
      staged = undefined;
    });

    /** Promote a fresh tree; what it answered, and whether it had to be freed from waiting for a writer. */
    async function promoteWatched() {
      const built = await build(at('out'));
      const assembly = await assemble(built, at('out'), at('tree'), null);
      return runWatched(
        () => staged,
        () =>
          promoteTree(at('tree'), at('runtime'), assembly).then(
            () => 'promoted',
            (error: Error) => error.message,
          ),
      );
    }

    /** Apply `change` to the staged manifest as soon as the promotion has verified the staged copy. */
    async function changeAfterVerified(change: (manifest: string) => Promise<void>) {
      const actual = await vi.importActual<typeof import('./manifest')>('./manifest');
      vi.mocked(verifyFiles).mockImplementation((async (root: string, manifest: Manifest) => {
        const problems = await actual.verifyFiles(root, manifest);
        if (root.includes('.next-')) {
          staged = path.join(root, 'manifest.json');
          await change(staged);
        }
        return problems;
      }) as never);
    }

    it('is left to the verification, and not read again, when it was a named pipe before the check', async () => {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(readdir).mockImplementation((async (target: string, options: never) => {
        if (staged === undefined && String(target).includes('.next-')) {
          staged = path.join(String(target), 'manifest.json');
          await actual.rm(staged);
          await makePipe(staged);
        }
        return actual.readdir(target, options);
      }) as never);

      expect(await promoteWatched()).toEqual({
        result:
          'the copy of the checked tree does not match its manifest: manifest.json is not a regular file',
        waited: false,
      });
      expect(await entries()).toEqual(['out', 'tree']);
    }, 20_000);

    it('is refused by name, and not waited for, when it became a named pipe after the check', async () => {
      await changeAfterVerified(async (manifest) => {
        await rm(manifest);
        await makePipe(manifest);
      });

      expect(await promoteWatched()).toEqual({
        result:
          'the copy of the checked tree does not match its manifest: ' +
          'manifest.json cannot be read (it is a named pipe, not a regular file)',
        waited: false,
      });
      expect(await entries()).toEqual(['out', 'tree']);
    }, 20_000);

    it('is refused when it is gone after the check', async () => {
      await changeAfterVerified((manifest) => rm(manifest));

      expect(await promoteWatched()).toEqual({
        result:
          'the copy of the checked tree does not match its manifest: manifest.json is missing',
        waited: false,
      });
      expect(await entries()).toEqual(['out', 'tree']);
    });
  });

  it('reports, after the promotion happened, a replaced generation that it could not remove', async () => {
    await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rm).mockImplementation((async (target: string, options: object) => {
      if (String(target).includes('.previous-')) throw new Error('busy');
      return actual.rm(target, options);
    }) as never);

    const refused = promoteTree(at('tree'), at('runtime'), assembly);
    await expect(refused).rejects.toBeInstanceOf(ReleaseError);
    const [previous] = await findLeftovers(at('runtime'));
    await expect(refused).rejects.toThrow(
      `promoted, but the replaced generation could not be removed from ${at(previous ?? '')} (busy); delete it by hand`,
    );

    expect(await snapshot(at('runtime'))).toEqual(await snapshot(at('tree')));
  });

  it('is not stopped by an obsolete file that is already gone from the runtime folder', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    await rm(at('runtime', old.pack.textures.baseColor));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

    await promoteTree(at('tree'), at('runtime'), assembly);

    expect(await snapshot(at('runtime'))).toEqual(await snapshot(at('tree')));
  });

  it('refuses a runtime folder that lost a file the new version no longer uses after the build read it', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await rm(at('runtime', old.pack.textures.baseColor));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toThrow(
      changedWhile(`its files changed: removed ${old.pack.textures.baseColor}`),
    );

    expect(await entries()).toEqual(['out', 'runtime', 'tree']);
  });
});

describe('assemble, check, promote, check', () => {
  it('leaves a runtime folder that passes the checker the assembled tree passed', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    expect((await checkRuntimeAssets(at('tree'), checksFor)).findings).toEqual([]);

    await promoteTree(at('tree'), at('runtime'), assembly);

    expect((await checkRuntimeAssets(at('runtime'), checksFor)).findings).toEqual([]);
    const promoted = await readManifest(at('runtime'));
    expect(Object.keys(promoted.packs)).toEqual(['characters/other.gltf', 'characters/test.gltf']);
  });
});
