CREATE TABLE `local_photo_edit` (
	`asset_id` text PRIMARY KEY NOT NULL,
	`recipe` text NOT NULL,
	`history` text NOT NULL,
	`history_cursor` integer NOT NULL,
	`version` integer NOT NULL,
	`width` integer,
	`height` integer,
	`size_bytes` integer NOT NULL,
	`modified_at` integer NOT NULL,
	`md5` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_local_photo_edit_file` ON `local_photo_edit` (`size_bytes`,`modified_at`);--> statement-breakpoint
CREATE TRIGGER `local_photo_edit_reused` AFTER INSERT ON `local_asset`
WHEN EXISTS (SELECT 1 FROM `local_photo_edit` e WHERE e.`asset_id` = NEW.`id`
               AND (e.`size_bytes` IS NOT NEW.`size_bytes` OR e.`modified_at` IS NOT NEW.`modified_at`)) BEGIN
  UPDATE `local_photo_edit` SET `asset_id` = '~' || `asset_id` || '#' || lower(hex(randomblob(6)))
    WHERE `asset_id` = NEW.`id` AND (`size_bytes` IS NOT NEW.`size_bytes` OR `modified_at` IS NOT NEW.`modified_at`);
END;--> statement-breakpoint
CREATE TRIGGER `local_photo_edit_changed` AFTER UPDATE OF `size_bytes`, `modified_at` ON `local_asset`
WHEN EXISTS (SELECT 1 FROM `local_photo_edit` e WHERE e.`asset_id` = NEW.`id`
               AND (e.`size_bytes` IS NOT NEW.`size_bytes` OR e.`modified_at` IS NOT NEW.`modified_at`))
  OR EXISTS (SELECT 1 FROM `local_photo_edit` e WHERE e.`asset_id` <> NEW.`id`
               AND e.`size_bytes` = NEW.`size_bytes` AND e.`modified_at` = NEW.`modified_at`) BEGIN
  UPDATE `local_photo_edit` SET `asset_id` = '~' || `asset_id` || '#' || lower(hex(randomblob(6)))
    WHERE `asset_id` = NEW.`id` AND (`size_bytes` IS NOT NEW.`size_bytes` OR `modified_at` IS NOT NEW.`modified_at`);
  UPDATE `local_photo_edit` SET `asset_id` = COALESCE((SELECT n.`id` FROM `local_asset` n
      WHERE n.`id` <> NEW.`id` AND n.`uri` IS NOT NULL
        AND n.`size_bytes` = `local_photo_edit`.`size_bytes` AND n.`modified_at` = `local_photo_edit`.`modified_at`
        AND COALESCE(n.`md5` = `local_photo_edit`.`md5`, 1)
        AND EXISTS (SELECT 1 FROM `local_album_asset` r WHERE r.`asset_id` = n.`id`)
        AND NOT EXISTS (SELECT 1 FROM `local_photo_edit` x WHERE x.`asset_id` = n.`id`)
      ORDER BY n.`name` IS NEW.`name` DESC, n.`added_at` DESC, n.`id` LIMIT 1), `asset_id`)
    WHERE `asset_id` = (SELECT e.`asset_id` FROM `local_photo_edit` e
        WHERE e.`size_bytes` = OLD.`size_bytes` AND e.`modified_at` = OLD.`modified_at`
          AND substr(e.`asset_id`, 1, length(NEW.`id`) + 2) = '~' || NEW.`id` || '#'
        ORDER BY e.`updated_at` DESC, e.`asset_id` LIMIT 1);
  UPDATE `local_photo_edit` SET `asset_id` = NEW.`id`
    WHERE `asset_id` = (SELECT e.`asset_id` FROM `local_photo_edit` e JOIN `local_asset` n ON n.`id` = NEW.`id`
        WHERE e.`size_bytes` = n.`size_bytes` AND e.`modified_at` = n.`modified_at` AND COALESCE(n.`md5` = e.`md5`, 1)
          AND NOT EXISTS (SELECT 1 FROM `local_album_asset` r WHERE r.`asset_id` = e.`asset_id`)
        ORDER BY e.`updated_at` DESC, e.`asset_id` LIMIT 1)
      AND EXISTS (SELECT 1 FROM `local_album_asset` r WHERE r.`asset_id` = NEW.`id`)
      AND NOT EXISTS (SELECT 1 FROM `local_photo_edit` x WHERE x.`asset_id` = NEW.`id`);
END;--> statement-breakpoint
CREATE TRIGGER `local_photo_edit_moved` AFTER DELETE ON `local_album_asset`
WHEN EXISTS (SELECT 1 FROM `local_photo_edit` e WHERE e.`asset_id` = OLD.`asset_id`)
  AND NOT EXISTS (SELECT 1 FROM `local_album_asset` r WHERE r.`asset_id` = OLD.`asset_id`) BEGIN
  UPDATE `local_photo_edit` SET `asset_id` = COALESCE((SELECT n.`id` FROM `local_asset` n
      WHERE n.`id` <> OLD.`asset_id` AND n.`uri` IS NOT NULL
        AND n.`size_bytes` = `local_photo_edit`.`size_bytes` AND n.`modified_at` = `local_photo_edit`.`modified_at`
        AND COALESCE(n.`md5` = `local_photo_edit`.`md5`, 1)
        AND EXISTS (SELECT 1 FROM `local_album_asset` r WHERE r.`asset_id` = n.`id`)
        AND NOT EXISTS (SELECT 1 FROM `local_photo_edit` x WHERE x.`asset_id` = n.`id`)
      ORDER BY n.`name` IS (SELECT o.`name` FROM `local_asset` o WHERE o.`id` = OLD.`asset_id`) DESC, n.`added_at` DESC, n.`id` LIMIT 1), `asset_id`)
    WHERE `asset_id` = OLD.`asset_id`;
END;--> statement-breakpoint
CREATE TRIGGER `local_photo_edit_back` AFTER INSERT ON `local_album_asset`
WHEN EXISTS (SELECT 1 FROM `local_photo_edit` e JOIN `local_asset` n ON n.`id` = NEW.`asset_id`
             WHERE e.`asset_id` <> NEW.`asset_id` AND e.`size_bytes` = n.`size_bytes` AND e.`modified_at` = n.`modified_at`) BEGIN
  UPDATE `local_photo_edit` SET `asset_id` = NEW.`asset_id`
    WHERE `asset_id` = (SELECT e.`asset_id` FROM `local_photo_edit` e JOIN `local_asset` n ON n.`id` = NEW.`asset_id`
        WHERE e.`size_bytes` = n.`size_bytes` AND e.`modified_at` = n.`modified_at` AND COALESCE(n.`md5` = e.`md5`, 1)
          AND NOT EXISTS (SELECT 1 FROM `local_album_asset` r WHERE r.`asset_id` = e.`asset_id`)
        ORDER BY e.`updated_at` DESC, e.`asset_id` LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM `local_photo_edit` x WHERE x.`asset_id` = NEW.`asset_id`);
END;
