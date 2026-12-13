import type { FileEntry, PictureEdit } from "../ipc";

export const ORIGINAL_RECIPE = '{"version":1}';

export type ShownEdits = ReadonlyMap<string, { modifiedMs: number; edit: PictureEdit | null }>;

const sizeOf = (value: unknown): number | null => (typeof value === "number" ? value : null);

export function shownEdit(recipe: string, width: number | null, height: number | null): PictureEdit | null {
  return recipe === ORIGINAL_RECIPE ? null : { recipe, width, height };
}

export function shownEditOfRow(column: string | null): PictureEdit | null {
  if (column === null) return null;
  const parsed: unknown = JSON.parse(column);
  if (!Array.isArray(parsed)) return null;
  const [recipe, width, height]: unknown[] = parsed;
  return typeof recipe === "string" ? shownEdit(recipe, sizeOf(width), sizeOf(height)) : null;
}

export function withShownEdits(files: FileEntry[], shown: ShownEdits | null): FileEntry[] {
  if (shown === null) return files;
  return files.map(file => {
    if (file.server) return file;
    const held = shown.get(file.path);
    const edit = held?.modifiedMs === file.modifiedMs ? held.edit : null;
    return file.edit?.recipe === edit?.recipe ? file : { ...file, edit };
  });
}
