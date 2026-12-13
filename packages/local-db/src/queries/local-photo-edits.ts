import { sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "../types";

export type LocalPhotoEditFile = { sizeBytes: number; modifiedAt: number };

export type LocalPhotoEditRow = {
  asset_id: string;
  recipe: string;
  history: string;
  history_cursor: number;
  version: number;
  updated_at: number;
};

export type LocalPhotoEditInput = {
  assetId: string;
  file: LocalPhotoEditFile;
  baseVersion: number;
  recipe: string;
  history: string;
  historyCursor: number;
  width: number | null;
  height: number | null;
};

export type SavedLocalPhotoEdit =
  | { status: "saved"; version: number }
  | { status: "movedOn"; version: number }
  | { status: "fileChanged" };

export type ShownLocalPhotoEdit = {
  uri: string;
  recipe: string;
  width: number | null;
  height: number | null;
  size_bytes: number;
  modified_at: number;
};

const EDIT_COLUMNS = sql`e.asset_id AS asset_id, e.recipe AS recipe, e.history AS history,
  e.history_cursor AS history_cursor, e.version AS version, e.updated_at AS updated_at`;

const ofFile = (edit: SQL, file: LocalPhotoEditFile): SQL =>
  sql`${edit}.size_bytes = ${file.sizeBytes} AND ${edit}.modified_at = ${file.modifiedAt}`;

export async function savedLocalPhotoEdit(
  db: AppDatabase,
  assetId: string,
  file: LocalPhotoEditFile
): Promise<LocalPhotoEditRow | null> {
  const row = await db.get<LocalPhotoEditRow | undefined>(
    sql`SELECT ${EDIT_COLUMNS} FROM local_photo_edit e WHERE e.asset_id = ${assetId} AND ${ofFile(sql`e`, file)}`
  );
  return row ?? null;
}

export async function earlierLocalPhotoEdit(db: AppDatabase, assetId: string): Promise<LocalPhotoEditRow | null> {
  const prefix = `~${assetId}#`;
  const row = await db.get<LocalPhotoEditRow | undefined>(
    sql`SELECT ${EDIT_COLUMNS} FROM local_photo_edit e WHERE substr(e.asset_id, 1, ${prefix.length}) = ${prefix}
        ORDER BY e.updated_at DESC, e.asset_id LIMIT 1`
  );
  return row ?? null;
}

const markEdited = (db: AppDatabase, assetId: string, now: number) =>
  db.run(sql`UPDATE local_asset SET edited_at = ${now} WHERE id = ${assetId}`);

export async function saveLocalPhotoEdit(
  db: AppDatabase,
  input: LocalPhotoEditInput,
  now = Date.now()
): Promise<SavedLocalPhotoEdit> {
  const { assetId, file, baseVersion } = input;
  const stored = sql`COALESCE((SELECT e.version FROM local_photo_edit e WHERE e.asset_id = ${assetId}), 0)`;
  const [saved, , found] = await db.batch([
    db.all<{ version: number }>(
      sql`INSERT INTO local_photo_edit
            (asset_id, recipe, history, history_cursor, version, width, height, size_bytes, modified_at, md5, updated_at)
          SELECT la.id, ${input.recipe}, ${input.history}, ${input.historyCursor}, ${baseVersion + 1}, ${input.width},
                 ${input.height}, la.size_bytes, la.modified_at, la.md5, ${now}
          FROM local_asset la
          WHERE la.id = ${assetId} AND ${ofFile(sql`la`, file)} AND ${stored} = ${baseVersion}
          ON CONFLICT(asset_id) DO UPDATE SET
            recipe = excluded.recipe, history = excluded.history, history_cursor = excluded.history_cursor,
            version = excluded.version, width = excluded.width, height = excluded.height,
            size_bytes = excluded.size_bytes, modified_at = excluded.modified_at, md5 = excluded.md5,
            updated_at = excluded.updated_at
          RETURNING version`
    ),
    markEdited(db, assetId, now),
    db.get<{ version: number }>(sql`SELECT ${stored} AS version`),
  ]);
  const version = saved[0]?.version;
  if (version !== undefined) return { status: "saved", version };
  return found.version === baseVersion ? { status: "fileChanged" } : { status: "movedOn", version: found.version };
}

export async function deleteLocalPhotoEdit(db: AppDatabase, assetId: string, now = Date.now()): Promise<void> {
  await db.batch([
    db.run(sql`DELETE FROM local_photo_edit WHERE asset_id = ${assetId}`),
    markEdited(db, assetId, now),
  ]);
}

export async function otherEditsOfFile(
  db: AppDatabase,
  assetId: string,
  file: LocalPhotoEditFile
): Promise<{ asset_id: string; uri: string | null }[]> {
  return db.all<{ asset_id: string; uri: string | null }>(
    sql`SELECT e.asset_id AS asset_id, la.uri AS uri
        FROM local_photo_edit e LEFT JOIN local_asset la ON la.id = e.asset_id
        WHERE ${ofFile(sql`e`, file)} AND e.asset_id <> ${assetId}
        ORDER BY e.updated_at DESC, e.asset_id`
  );
}

export async function followLocalPhotoEdit(
  db: AppDatabase,
  from: { assetId: string; file: LocalPhotoEditFile },
  to: { assetId: string; file: LocalPhotoEditFile }
): Promise<void> {
  await db.run(
    sql`UPDATE OR IGNORE local_photo_edit
        SET asset_id = ${to.assetId}, size_bytes = ${to.file.sizeBytes}, modified_at = ${to.file.modifiedAt}, md5 = NULL
        WHERE asset_id = ${from.assetId} AND ${ofFile(sql`local_photo_edit`, from.file)}`
  );
}

export async function shownLocalPhotoEdits(db: AppDatabase): Promise<ShownLocalPhotoEdit[]> {
  return db.all<ShownLocalPhotoEdit>(
    sql`SELECT la.uri AS uri, e.recipe AS recipe, e.width AS width, e.height AS height,
               e.size_bytes AS size_bytes, e.modified_at AS modified_at
        FROM local_photo_edit e JOIN local_asset la ON la.id = e.asset_id WHERE la.uri IS NOT NULL`
  );
}

export const SHOWN_PHOTO_EDIT = sql`(SELECT json_array(e.recipe, e.width, e.height) FROM local_photo_edit e
  WHERE e.asset_id = la.id AND e.size_bytes = la.size_bytes AND e.modified_at = la.modified_at)`;
