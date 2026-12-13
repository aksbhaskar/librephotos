import { sql } from "drizzle-orm";
import { MIGRATIONS, wipeAndRebuild } from "../migrate";
import {
  addFolderRoot,
  localAssetByUri,
  removeFolderRoot,
  removeLocalPaths,
  renameLocalPaths,
  upsertLooseFile,
  upsertWalkedFiles,
  type WalkedFile,
} from "../queries/library";
import {
  deleteLocalPhotoEdit,
  earlierLocalPhotoEdit,
  followLocalPhotoEdit,
  otherEditsOfFile,
  savedLocalPhotoEdit,
  saveLocalPhotoEdit,
  shownLocalPhotoEdits,
  type SavedLocalPhotoEdit,
} from "../queries/local-photo-edits";
import { createTestDb, type TestDb } from "../testing";

const PICTURES = "C:\\Users\\me\\Pictures";
const pictures = { id: "root-1", path: PICTURES };

const file = (name: string, size: number, mtimeMs = 1000): WalkedFile => ({
  path: `${PICTURES}\\${name}`,
  folder: PICTURES,
  name,
  size,
  mtimeMs,
  kind: "image",
});
const stampOf = (f: WalkedFile) => ({ sizeBytes: f.size, modifiedAt: f.mtimeMs });
const recipe = (exposure: number) => JSON.stringify({ version: 1, light: { exposure } });

const a = file("a.jpg", 100);

describe("photo edits kept on this computer", () => {
  let t: TestDb;
  beforeEach(async () => {
    t = createTestDb();
    await addFolderRoot(t.db, { ...pictures, title: "Pictures" }, 1);
    await upsertWalkedFiles(t.db, pictures, [a]);
  });
  afterEach(() => t.close());

  async function idOf(f: WalkedFile): Promise<string> {
    const row = await localAssetByUri(t.db, f.path);
    if (!row) throw new Error(`no row for ${f.path}`);
    return row.id;
  }

  async function save(f: WalkedFile, exposure: number, baseVersion = 0, now = 5): Promise<SavedLocalPhotoEdit> {
    return saveLocalPhotoEdit(
      t.db,
      {
        assetId: await idOf(f),
        file: stampOf(f),
        baseVersion,
        recipe: recipe(exposure),
        history: "[]",
        historyCursor: -1,
        width: 30,
        height: 20,
      },
      now
    );
  }

  const shownAt = async (f: WalkedFile): Promise<string | null> => (await localAssetByUri(t.db, f.path))?.edit ?? null;
  const shown = (exposure: number) => JSON.stringify([recipe(exposure), 30, 20]);

  it("shows a saved edit with the photo and gives it back to the editor", async () => {
    expect(await save(a, 1)).toEqual({ status: "saved", version: 1 });
    expect(await shownAt(a)).toBe(shown(1));
    expect(await savedLocalPhotoEdit(t.db, await idOf(a), stampOf(a))).toMatchObject({ recipe: recipe(1), version: 1 });
    expect(await shownLocalPhotoEdits(t.db)).toEqual([
      { uri: a.path, recipe: recipe(1), width: 30, height: 20, size_bytes: 100, modified_at: 1000 },
    ]);
  });

  it("refuses a save over a newer edit and takes it with that edit's version", async () => {
    await save(a, 1);
    expect(await save(a, 2)).toEqual({ status: "movedOn", version: 1 });
    expect(await shownAt(a)).toBe(shown(1));
    expect(await save(a, 2, 1)).toEqual({ status: "saved", version: 2 });
    expect(await shownAt(a)).toBe(shown(2));
  });

  it("refuses a save for a file that changed while the editor was open", async () => {
    await upsertWalkedFiles(t.db, pictures, [{ ...a, size: 101 }]);
    expect(await save(a, 1)).toEqual({ status: "fileChanged" });
    expect(await shownLocalPhotoEdits(t.db)).toEqual([]);
  });

  it("goes back to the original", async () => {
    await save(a, 1);
    await deleteLocalPhotoEdit(t.db, await idOf(a));
    expect(await shownAt(a)).toBeNull();
    expect(await save(a, 2)).toEqual({ status: "saved", version: 1 });
  });

  it("takes an edit off a photo another program changed, and keeps it for the editor to offer", async () => {
    await save(a, 1);
    const changed = { ...a, size: 101, mtimeMs: 2000 };
    await upsertWalkedFiles(t.db, pictures, [changed]);
    expect(await shownAt(a)).toBeNull();
    expect(await earlierLocalPhotoEdit(t.db, await idOf(a))).toMatchObject({ recipe: recipe(1) });
    await upsertWalkedFiles(t.db, pictures, [a]);
    expect(await shownAt(a)).toBe(shown(1));
  });

  it("follows the app's own write into the file", async () => {
    await save(a, 1);
    const written = { ...a, size: 140, mtimeMs: 3000 };
    const id = await idOf(a);
    await followLocalPhotoEdit(t.db, { assetId: id, file: stampOf(a) }, { assetId: id, file: stampOf(written) });
    await upsertWalkedFiles(t.db, pictures, [written]);
    expect(await shownAt(a)).toBe(shown(1));
  });

  it("follows a rename the watcher paired and one only a rescan sees, in either order", async () => {
    await save(a, 1);
    const b = file("b.jpg", 100);
    await renameLocalPaths(t.db, pictures, [{ from: a.path, to: b.path, dir: false }]);
    expect(await shownAt(b)).toBe(shown(1));
    const c = file("c.jpg", 100);
    await upsertWalkedFiles(t.db, pictures, [c]);
    await removeLocalPaths(t.db, [b.path]);
    expect(await shownAt(c)).toBe(shown(1));
    await removeLocalPaths(t.db, [c.path]);
    await upsertWalkedFiles(t.db, pictures, [a]);
    expect(await shownAt(a)).toBe(shown(1));
  });

  it("follows the photo when another program renames it and puts a new file in its place", async () => {
    await save(a, 1);
    const old = file("a-original.jpg", 100);
    const fresh = { ...a, size: 222, mtimeMs: 4000 };
    await upsertWalkedFiles(t.db, pictures, [old]);
    await upsertWalkedFiles(t.db, pictures, [fresh]);
    expect(await shownAt(old)).toBe(shown(1));
    expect(await shownAt(a)).toBeNull();
    expect(await earlierLocalPhotoEdit(t.db, await idOf(a))).toBeNull();
  });

  it("follows a photo moved over another edited one", async () => {
    const b = file("b.jpg", 200);
    await upsertWalkedFiles(t.db, pictures, [b]);
    await save(a, 1);
    await save(b, 2);
    const over = { ...a, size: b.size, mtimeMs: b.mtimeMs };
    await upsertWalkedFiles(t.db, pictures, [over]);
    await removeLocalPaths(t.db, [b.path]);
    expect(await shownAt(a)).toBe(shown(2));
  });

  it("never shows an edit on another photo that takes the path after the library was read again", async () => {
    await save(a, 1);
    await wipeAndRebuild(t.executor, { migrations: MIGRATIONS });
    await addFolderRoot(t.db, { ...pictures, title: "Pictures" }, 1);
    const other = { ...a, size: 300, mtimeMs: 9000 };
    const moved = file("moved.jpg", 100);
    await upsertWalkedFiles(t.db, pictures, [other, moved]);
    expect(await shownAt(other)).toBeNull();
    expect(await shownAt(moved)).toBe(shown(1));
  });

  it("comes back with the folder, and with a photo opened before its folder was added", async () => {
    await save(a, 1);
    await removeFolderRoot(t.db, pictures.id);
    await addFolderRoot(t.db, { ...pictures, title: "Pictures" }, 1);
    await upsertWalkedFiles(t.db, pictures, [a]);
    expect(await shownAt(a)).toBe(shown(1));
    const loose: WalkedFile = { ...file("x.jpg", 500), path: "D:\\x.jpg", folder: "D:\\" };
    await upsertLooseFile(t.db, loose);
    await save(loose, 3);
    expect(await shownLocalPhotoEdits(t.db)).toHaveLength(2);
    const inLibrary = file("x.jpg", 500);
    await upsertWalkedFiles(t.db, pictures, [inLibrary]);
    expect(await shownAt(inLibrary)).toBe(shown(3));
  });

  it("gives an edit to the newest of several rows only once, and never to a photo with another hash", async () => {
    await t.db.run(sql`UPDATE local_asset SET md5 = 'one' WHERE uri = ${a.path}`);
    await save(a, 1);
    const twin = file("twin.jpg", 100);
    await upsertWalkedFiles(t.db, pictures, [twin]);
    await t.db.run(sql`UPDATE local_asset SET md5 = 'two' WHERE uri = ${twin.path}`);
    await removeLocalPaths(t.db, [a.path]);
    expect(await shownAt(twin)).toBeNull();
    expect(await otherEditsOfFile(t.db, await idOf(twin), stampOf(twin))).toEqual([{ asset_id: a.path, uri: null }]);
  });
});
