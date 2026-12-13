import type { PhotoEditUpdate } from "@librephotos/api-client/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Entry = { path: string; folder: string; name: string; size: number; mtimeMs: number; sidecarMs: number | null; kind: "image" };

const fake = vi.hoisted(() => ({ disk: new Map<string, Entry>(), exported: [] as unknown[] }));

vi.mock("../db/database", async () => ({ db: (await import("../test/nodeDb")).sharedNodeDb().db, hub: { watch: () => () => undefined } }));
vi.mock("../db/live", () => ({ createLiveStore: () => ({ use: () => [null, () => undefined] }) }));
vi.mock("../ipc", () => ({
  inTauri: true,
  placesLookup: async () => [],
  placesVersion: async () => "none",
  exportEdited: async (...asked: unknown[]) => {
    fake.exported.push(asked);
    return "D:/photos/a-edited.jpg";
  },
}));
vi.mock("../db/seams", () => ({ statPaths: async (paths: string[]) => paths.map(p => fake.disk.get(p) ?? null) }));

const { sharedNodeDb } = await import("../test/nodeDb");
const { addFolderRoot } = await import("@librephotos/local-db");
const { exportPictureEdit, keepingPictureEdit, openPictureEdit, revertPictureEdit, savePictureEdit, turnPictureEdit } = await import("./pictureEdits");
const { db, rows } = sharedNodeDb();

const PHOTO = "D:/photos/a.jpg";
const FULL = { width: 600, height: 400 };

function put(path: string, mtimeMs: number, size = 100) {
  const cut = path.lastIndexOf("/");
  fake.disk.set(path, { path, folder: path.slice(0, cut), name: path.slice(cut + 1), size, mtimeMs, sidecarMs: null, kind: "image" });
}

const exposure = (value: number): PhotoEditUpdate => {
  const settings = { version: 1 as const, light: { exposure: value } };
  return { settings, history: [{ action: "set", control: "light.exposure", value, at: "2026-12-13T10:00:00Z", settings }], history_cursor: 0 };
};

const save = async (value: number, path = PHOTO) => {
  const { stamp, edit } = await openPictureEdit(path);
  return savePictureEdit(path, stamp, edit.version, exposure(value), FULL);
};

const settingsNow = async (path = PHOTO) => (await openPictureEdit(path)).edit.settings;

beforeEach(async () => {
  for (const table of ["local_photo_edit", "local_asset", "local_album"]) sharedNodeDb().sqlite.exec(`DELETE FROM ${table}`);
  fake.disk.clear();
  fake.exported.length = 0;
  put(PHOTO, 1000);
  await addFolderRoot(db, { id: "r1", path: "D:/photos", title: "photos" });
});

describe("edits of photos on this computer", () => {
  it("are saved, opened again with their history and gone after a revert", async () => {
    expect(await save(0.5)).toEqual({ status: "saved", version: 1 });
    const { edit } = await openPictureEdit(PHOTO);
    expect(edit).toMatchObject({ version: 1, settings: { light: { exposure: 0.5 } }, history_cursor: 0 });
    expect(edit.history).toHaveLength(1);
    await revertPictureEdit(PHOTO);
    expect((await openPictureEdit(PHOTO)).edit).toMatchObject({ version: 0, settings: { version: 1 } });
  });

  it("work on a file that is in no library folder", async () => {
    put("E:/loose/b.jpg", 5);
    expect(await save(0.2, "E:/loose/b.jpg")).toMatchObject({ status: "saved" });
    expect(await settingsNow("E:/loose/b.jpg")).toMatchObject({ light: { exposure: 0.2 } });
  });

  it("are not saved over a newer edit of the same photo", async () => {
    const first = await openPictureEdit(PHOTO);
    await save(0.5);
    expect(await savePictureEdit(PHOTO, first.stamp, 0, exposure(1), FULL)).toEqual({ status: "movedOn", version: 1 });
    expect(await settingsNow()).toMatchObject({ light: { exposure: 0.5 } });
  });

  it("are not saved for a file that changed while the editor was open", async () => {
    const { stamp } = await openPictureEdit(PHOTO);
    put(PHOTO, 2000, 120);
    expect(await savePictureEdit(PHOTO, stamp, 0, exposure(1), FULL)).toEqual({ status: "fileChanged" });
  });

  it("are offered, not applied, after another program changed the file", async () => {
    await save(0.5);
    put(PHOTO, 2000, 120);
    const opened = await openPictureEdit(PHOTO);
    expect(opened.edit.version).toBe(0);
    expect(opened.earlier?.light.exposure).toBe(0.5);
    await expect(exportPictureEdit(PHOTO)).rejects.toThrow();
    expect(fake.exported).toEqual([]);
  });

  it("stay with the photo when the app itself writes the file", async () => {
    await save(0.5);
    await keepingPictureEdit(PHOTO, async () => put(PHOTO, 3000, 130));
    expect(await settingsNow()).toMatchObject({ light: { exposure: 0.5 } });
  });

  it("turn with the photo instead of turning the file, as a step that can be undone", async () => {
    expect(await turnPictureEdit(PHOTO, true)).toBe(false);
    await save(0.5);
    expect(await turnPictureEdit(PHOTO, true)).toBe(true);
    const { edit } = await openPictureEdit(PHOTO);
    expect(edit.settings).toMatchObject({ light: { exposure: 0.5 }, geometry: { orientation: 90 } });
    expect(edit.history).toHaveLength(2);
    expect(rows("SELECT width, height FROM local_photo_edit")).toEqual([{ width: 400, height: 600 }]);
  });

  it("are exported for the file they were made for", async () => {
    await save(0.5);
    expect(await exportPictureEdit(PHOTO)).toBe("D:/photos/a-edited.jpg");
    expect(fake.exported).toEqual([[PHOTO, { modifiedMs: 1000, size: 100 }, '{"version":1,"light":{"exposure":0.5}}']]);
  });
});
