import { EditHistoryStep, EditRecipe, type PhotoEdit, type PhotoEditUpdate } from "@librephotos/api-client/core";
import {
  deleteLocalPhotoEdit,
  earlierLocalPhotoEdit,
  followLocalPhotoEdit,
  localAssetByUri,
  otherEditsOfFile,
  savedLocalPhotoEdit,
  saveLocalPhotoEdit,
  shownLocalPhotoEdits,
  type LocalPhotoEditFile,
  type LocalPhotoEditRow,
} from "@librephotos/local-db";
import { outputSize, type Size } from "@librephotos/photo-editor/engine/geometry";
import { isIdentity, toDense, toSparse, type Recipe } from "@librephotos/photo-editor/engine/recipe";
import { turnQuarter } from "@librephotos/photo-editor/crop/quarterTurn";
import { HISTORY_LIMIT } from "@librephotos/photo-editor/state/session";
import { db } from "../db/database";
import { createLiveStore } from "../db/live";
import { statPaths } from "../db/seams";
import { t } from "../i18n";
import { exportEdited, inTauri } from "../ipc";
import { changingFile, syncPath, writeLooseFile } from "../library/indexer";
import { inPhotoLane } from "./photoLane";
import { shownEdit, type ShownEdits } from "./shownEdit";

const NO_EDIT: PhotoEditUpdate = { settings: { version: 1 }, history: [], history_cursor: -1 };
const History = EditHistoryStep.array();

type OnDisk = { assetId: string; path: string; file: LocalPhotoEditFile };

export type OpenedPictureEdit = { stamp: LocalPhotoEditFile; edit: PhotoEdit; earlier: Recipe | null };

export type SavedPictureEdit = { status: "saved"; version: number } | { status: "movedOn"; version: number } | { status: "fileChanged" };

const sameFile = (a: LocalPhotoEditFile, b: LocalPhotoEditFile): boolean => a.sizeBytes === b.sizeBytes && a.modifiedAt === b.modifiedAt;

async function stampOf(path: string): Promise<LocalPhotoEditFile> {
  const [entry] = await statPaths([path]);
  if (!entry) throw new Error(t("editErrors.notMedia", { path }));
  return { sizeBytes: entry.size, modifiedAt: entry.mtimeMs };
}

async function onDisk(path: string): Promise<OnDisk | null> {
  await syncPath(path);
  const [row, file] = await Promise.all([localAssetByUri(db, path), stampOf(path)]);
  if (!row) return null;
  return { assetId: row.id, path, file };
}

async function inDatabase(path: string): Promise<OnDisk> {
  const known = await onDisk(path);
  if (known) return known;
  const [entry] = await statPaths([path]);
  if (!entry) throw new Error(t("editErrors.notMedia", { path }));
  return { assetId: await writeLooseFile(entry), path: entry.path, file: { sizeBytes: entry.size, modifiedAt: entry.mtimeMs } };
}

function storedUpdate(row: LocalPhotoEditRow): PhotoEditUpdate {
  const settings = EditRecipe.parse(JSON.parse(row.recipe));
  return { settings, history: History.parse(JSON.parse(row.history)), history_cursor: row.history_cursor };
}

function asPhotoEdit(path: string, update: PhotoEditUpdate, version: number): PhotoEdit {
  const { settings, history, history_cursor } = update;
  return { photo_id: path, settings, history, history_cursor, version, rendition: "none", updated_at: null };
}

export async function openPictureEdit(path: string): Promise<OpenedPictureEdit> {
  const known = await onDisk(path);
  if (!known) return { stamp: await stampOf(path), edit: asPhotoEdit(path, NO_EDIT, 0), earlier: null };
  const row = await savedLocalPhotoEdit(db, known.assetId, known.file);
  if (row) return { stamp: known.file, edit: asPhotoEdit(path, storedUpdate(row), row.version), earlier: null };
  const earlier = await earlierLocalPhotoEdit(db, known.assetId);
  return {
    stamp: known.file,
    edit: asPhotoEdit(path, NO_EDIT, 0),
    earlier: earlier ? toDense(storedUpdate(earlier).settings) : null,
  };
}

async function straysOf({ assetId, file }: OnDisk): Promise<string[]> {
  const others = await otherEditsOfFile(db, assetId, file);
  const uris = others.flatMap(o => (o.uri === null ? [] : [o.uri]));
  const there = new Set<string>();
  (await statPaths(uris)).forEach((entry, i) => {
    const uri = uris[i];
    if (entry && uri !== undefined && sameFile({ sizeBytes: entry.size, modifiedAt: entry.mtimeMs }, file)) there.add(uri);
  });
  return others.filter(o => o.uri === null || !there.has(o.uri)).map(o => o.asset_id);
}

async function dropStrays(photo: OnDisk): Promise<void> {
  for (const id of await straysOf(photo)) await deleteLocalPhotoEdit(db, id);
}

async function write(photo: OnDisk, update: PhotoEditUpdate, baseVersion: number, size: Size | null): Promise<SavedPictureEdit> {
  const saved = await saveLocalPhotoEdit(db, {
    assetId: photo.assetId,
    file: photo.file,
    baseVersion,
    recipe: JSON.stringify(update.settings),
    history: JSON.stringify(update.history),
    historyCursor: update.history_cursor,
    width: size?.width ?? null,
    height: size?.height ?? null,
  });
  if (saved.status === "saved") await dropStrays(photo);
  return saved;
}

export function savePictureEdit(
  path: string,
  opened: LocalPhotoEditFile,
  baseVersion: number,
  update: PhotoEditUpdate,
  fullSize: Size,
): Promise<SavedPictureEdit> {
  return inPhotoLane(path, async () => {
    const photo = await inDatabase(path);
    if (!sameFile(photo.file, opened)) return { status: "fileChanged" };
    return write(photo, update, baseVersion, outputSize(toDense(update.settings).geometry, fullSize));
  });
}

export function revertPictureEdit(path: string): Promise<void> {
  return inPhotoLane(path, async () => {
    const photo = await onDisk(path);
    if (!photo) return;
    await deleteLocalPhotoEdit(db, photo.assetId);
    await dropStrays(photo);
  });
}

async function editToFollow(path: string): Promise<{ assetId: string; photo: OnDisk } | null> {
  const row = await localAssetByUri(db, path);
  if (!row) return null;
  const photo: OnDisk = { assetId: row.id, path, file: await stampOf(path) };
  if (await savedLocalPhotoEdit(db, photo.assetId, photo.file)) return { assetId: photo.assetId, photo };
  const [stray] = await straysOf(photo);
  return stray === undefined ? null : { assetId: stray, photo };
}

export async function keepingPictureEdit<T>(path: string, changeFile: () => Promise<T>): Promise<T> {
  if (!inTauri) return changeFile();
  const held = await editToFollow(path);
  if (!held) return changeFile();
  const { assetId, photo } = held;
  return changingFile(path, changeFile, async () => {
    const now = await stampOf(path);
    if (!sameFile(now, photo.file)) await followLocalPhotoEdit(db, { assetId, file: photo.file }, { assetId: photo.assetId, file: now });
  });
}

export function turnPictureEdit(path: string, clockwise: boolean): Promise<boolean> {
  return inPhotoLane(path, async () => {
    const photo = inTauri ? await onDisk(path) : null;
    const row = photo ? await savedLocalPhotoEdit(db, photo.assetId, photo.file) : null;
    if (!photo || !row) return false;
    const update = storedUpdate(row);
    const recipe = toDense(update.settings);
    if (isIdentity(recipe)) return false;
    const turned: Recipe = { ...recipe, geometry: turnQuarter(recipe.geometry, clockwise ? "right" : "left") };
    const settings = toSparse(turned);
    const step: EditHistoryStep = {
      action: "set",
      control: "geometry.orientation",
      value: turned.geometry.orientation,
      at: new Date().toISOString(),
      settings,
    };
    const history = [...update.history.slice(0, update.history_cursor + 1), step].slice(-HISTORY_LIMIT);
    const shown = (await shownLocalPhotoEdits(db)).find(e => e.uri === photo.path);
    const size = shown?.width && shown.height ? { width: shown.height, height: shown.width } : null;
    const saved = await write(photo, { settings, history, history_cursor: history.length - 1 }, row.version, size);
    return saved.status === "saved";
  });
}

export async function exportPictureEdit(path: string): Promise<string> {
  const { file, recipe } = await inPhotoLane(path, async () => {
    const photo = await onDisk(path);
    const row = photo ? await savedLocalPhotoEdit(db, photo.assetId, photo.file) : null;
    if (!photo || !row) throw new Error(t("editor.earlier"));
    return { file: photo.file, recipe: row.recipe };
  });
  return exportEdited(path, { modifiedMs: file.modifiedAt, size: file.sizeBytes }, recipe);
}

const SHOWN_GAP_MS = 200;
const shownStore = createLiveStore<ShownEdits | null>(null, 1, SHOWN_GAP_MS);

async function loadShown(): Promise<ShownEdits> {
  if (!inTauri) return new Map();
  return new Map(
    (await shownLocalPhotoEdits(db)).map(({ uri, recipe, width, height, modified_at }) => [
      uri,
      { modifiedMs: modified_at, edit: shownEdit(recipe, width, height) },
    ]),
  );
}

export function useShownEdits(): ShownEdits | null {
  return shownStore.use("shown", ["local_photo_edit", "local_asset"], loadShown)[0];
}
