use std::collections::HashSet;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};

use exif::experimental::Writer;
use exif::{Context, Exif, Field, In, Tag, Value};

use super::Edit;
use super::render::Cancel;
use super::show::rendered;
use crate::filelock::{self, Stamp};
use crate::formats::{FileKind, ext_of, kind_of_ext};
use crate::info::{self, ImageInfo};
use crate::server::download::{part_path, sweep_stale_parts};
use crate::xmp::{self, Edits, LatLon};

const EXPORT_QUALITY: u8 = 92;
const MAX_NAMES: u32 = 10_000;
const MAX_VALUE_BYTES: usize = 4096;
const MAX_SEGMENT: usize = 0xFFFF - 8;

const PICTURE_TAGS: [Tag; 11] = [
    Tag::ImageDescription,
    Tag::Make,
    Tag::Model,
    Tag::Software,
    Tag::DateTime,
    Tag::Artist,
    Tag::Copyright,
    Tag::XResolution,
    Tag::YResolution,
    Tag::ResolutionUnit,
    Tag::YCbCrPositioning,
];

const REPLACED_TAGS: [Tag; 6] = [
    Tag::PixelXDimension,
    Tag::PixelYDimension,
    Tag::ColorSpace,
    Tag::MakerNote,
    Tag::RelatedSoundFile,
    Tag::ComponentsConfiguration,
];

fn field(tag: Tag, value: Value) -> Field {
    Field {
        tag,
        ifd_num: In::PRIMARY,
        value,
    }
}

fn text(value: &str) -> Value {
    Value::Ascii(vec![value.as_bytes().to_vec()])
}

fn value_bytes(value: &Value) -> Option<usize> {
    Some(match value {
        Value::Byte(v) => v.len(),
        Value::Ascii(v) => v.iter().map(|s| s.len() + 1).sum(),
        Value::Short(v) => v.len() * 2,
        Value::Long(v) => v.len() * 4,
        Value::Rational(v) => v.len() * 8,
        Value::SByte(v) => v.len(),
        Value::Undefined(v, _) => v.len(),
        Value::SShort(v) => v.len() * 2,
        Value::SLong(v) => v.len() * 4,
        Value::SRational(v) => v.len() * 8,
        Value::Float(v) => v.len() * 4,
        Value::Double(v) => v.len() * 8,
        Value::Unknown(..) => return None,
    })
}

fn is_kept(field: &Field) -> bool {
    let known = match field.tag.context() {
        Context::Tiff => PICTURE_TAGS.contains(&field.tag),
        Context::Exif => !REPLACED_TAGS.contains(&field.tag),
        Context::Gps => true,
        _ => false,
    };
    field.ifd_num == In::PRIMARY
        && known
        && value_bytes(&field.value).is_some_and(|n| (1..=MAX_VALUE_BYTES).contains(&n))
}

fn source_exif(path: &Path) -> Option<Exif> {
    if kind_of_ext(&ext_of(path)) == Some(FileKind::Raw) {
        let tiff = crate::decode::raw::exif_tiff(path)?;
        return exif::Reader::new().read_raw(tiff).ok();
    }
    info::read_exif_file(path)
}

fn exif_of_the_copy(source: Option<&Exif>, shown: &ImageInfo, size: (u32, u32)) -> Option<Vec<u8>> {
    let mut seen = HashSet::new();
    let mut fields: Vec<Field> = source
        .into_iter()
        .flat_map(Exif::fields)
        .filter(|f| is_kept(f) && seen.insert(f.tag))
        .map(|f| field(f.tag, f.value.clone()))
        .collect();
    let taken = shown
        .taken_at
        .as_deref()
        .and_then(|t| t.get(..19))
        .map(|t| t.replacen('-', ":", 2).replace('T', " "));
    for (tag, value) in [
        (Tag::Make, shown.camera_make.as_deref()),
        (Tag::Model, shown.camera_model.as_deref()),
        (Tag::DateTimeOriginal, taken.as_deref()),
    ] {
        if let Some(value) = value.filter(|v| v.is_ascii())
            && seen.insert(tag)
        {
            fields.push(field(tag, text(value)));
        }
    }
    fields.push(field(Tag::Orientation, Value::Short(vec![1])));
    fields.push(field(Tag::ColorSpace, Value::Short(vec![1])));
    fields.push(field(Tag::PixelXDimension, Value::Long(vec![size.0])));
    fields.push(field(Tag::PixelYDimension, Value::Long(vec![size.1])));
    let mut writer = Writer::new();
    for field in &fields {
        writer.push_field(field);
    }
    let mut tiff = Cursor::new(Vec::new());
    writer.write(&mut tiff, false).ok()?;
    Some(tiff.into_inner()).filter(|t| t.len() <= MAX_SEGMENT)
}

fn with_exif(jpeg: Vec<u8>, tiff: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(jpeg.len() + tiff.len() + 10);
    out.extend_from_slice(&jpeg[..2]);
    out.extend_from_slice(&[0xFF, 0xE1]);
    out.extend_from_slice(&((tiff.len() + 8) as u16).to_be_bytes());
    out.extend_from_slice(b"Exif\0\0");
    out.extend_from_slice(tiff);
    out.extend_from_slice(&jpeg[2..]);
    out
}

fn added_by_hand(shown: &ImageInfo, tiff: Option<&[u8]>) -> Edits {
    let mut kept = ImageInfo::default();
    if let Some(exif) = tiff.and_then(|t| exif::Reader::new().read_raw(t.to_vec()).ok()) {
        info::fill_from_exif(&mut kept, &exif);
    }
    let seconds = |taken: &Option<String>| taken.as_deref().map(|t| t.get(..19).map(str::to_owned));
    let moved = match (&shown.gps, &kept.gps) {
        (Some(a), Some(b)) => (a.lat - b.lat).abs() > 1e-5 || (a.lon - b.lon).abs() > 1e-5,
        (Some(_), None) => true,
        (None, _) => false,
    };
    Edits {
        rating: shown.rating.filter(|r| *r > 0),
        caption: shown.caption.clone(),
        keywords: (!shown.keywords.is_empty()).then(|| shown.keywords.clone()),
        taken_at: shown
            .taken_at
            .clone()
            .filter(|_| seconds(&shown.taken_at) != seconds(&kept.taken_at)),
        location: shown.gps.as_ref().filter(|_| moved).map(|gps| {
            Some(LatLon {
                lat: gps.lat,
                lon: gps.lon,
            })
        }),
    }
}

fn name_of_copy(path: &Path, number: u32) -> Option<PathBuf> {
    let stem = path.file_stem()?.to_string_lossy();
    let name = if number == 1 {
        format!("{stem}-edited.jpg")
    } else {
        format!("{stem}-edited-{number}.jpg")
    };
    Some(path.with_file_name(name))
}

#[cfg(windows)]
fn move_to_free_name(from: &Path, to: &Path) -> std::io::Result<()> {
    use windows::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
    use windows::core::HSTRING;
    unsafe {
        MoveFileExW(
            &HSTRING::from(from),
            &HSTRING::from(to),
            MOVEFILE_WRITE_THROUGH,
        )
    }
    .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xFFFF))
}

#[cfg(not(windows))]
fn move_to_free_name(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::io::ErrorKind;
    match std::fs::hard_link(from, to) {
        Ok(()) => {
            let _ = std::fs::remove_file(from);
            Ok(())
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Err(e),
        Err(_) => {
            let mut target = std::fs::File::create_new(to)?;
            let copied = std::fs::File::open(from)
                .and_then(|mut source| std::io::copy(&mut source, &mut target))
                .and_then(|_| target.sync_all());
            let _ = std::fs::remove_file(if copied.is_ok() { from } else { to });
            copied
        }
    }
}

fn publish(part: &Path, photo: &Path) -> Result<PathBuf, String> {
    for number in 1..MAX_NAMES {
        let Some(target) = name_of_copy(photo, number) else {
            break;
        };
        if target.symlink_metadata().is_ok() {
            continue;
        }
        match move_to_free_name(part, &target) {
            Ok(()) => return Ok(target),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("no free file name for the copy".into())
}

fn write_part(part: &Path, jpeg: &[u8], like: Option<std::time::SystemTime>) -> Result<(), String> {
    let write = || -> std::io::Result<()> {
        let mut file = std::fs::File::create_new(part)?;
        file.write_all(jpeg)?;
        if let Some(time) = like {
            file.set_modified(time)?;
        }
        file.sync_all()
    };
    write().map_err(|e| e.to_string())
}

fn changed() -> String {
    crate::texts::tr(
        "The photo changed on disk meanwhile, so no copy was made. Open the editor again.",
        "Das Foto wurde inzwischen auf der Festplatte geändert, daher wurde keine Kopie erstellt. Öffne den Editor noch einmal.",
    )
    .into()
}

pub fn export(path: &Path, edit: &Edit, expected: Option<(i64, u64)>) -> Result<PathBuf, String> {
    let before: Stamp = filelock::stamp(path)?;
    if expected.is_some_and(|known| super::queue::file_identity(path) != Some(known)) {
        return Err(changed());
    }
    let shown = info::image_info(&path.to_string_lossy())?;
    let exif = source_exif(path);
    let dated = shown.taken_at.is_some();
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let pixels = rendered(path, edit.recipe(), None, &Cancel::default())?;
    let size = (pixels.width, pixels.height);
    let mut jpeg = pixels.encode_jpeg_full_chroma(EXPORT_QUALITY)?.bytes;
    let tiff = exif_of_the_copy(exif.as_ref(), &shown, size);
    if let Some(tiff) = &tiff {
        jpeg = with_exif(jpeg, tiff);
    }
    let edits = added_by_hand(&shown, tiff.as_deref());
    if !edits.is_empty() {
        jpeg = xmp::files::jpeg_with(jpeg, &edits)?;
    }
    if filelock::stamp(path)? != before {
        return Err(changed());
    }
    let first = name_of_copy(path, 1).ok_or("the photo has no file name")?;
    sweep_stale_parts(&first);
    let part = part_path(&first).ok_or("the photo has no file name")?;
    let published =
        write_part(&part, &jpeg, modified.filter(|_| !dated)).and_then(|()| publish(&part, path));
    if published.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    published
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lpview-export-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn photo(dir: &Path) -> PathBuf {
        let path = dir.join("IMG 1.jpg");
        let picture = image::RgbImage::from_fn(120, 80, |x, y| {
            image::Rgb([(x * 2) as u8, (y * 3) as u8, 90])
        });
        let mut jpeg = Cursor::new(Vec::new());
        picture
            .write_to(&mut jpeg, image::ImageFormat::Jpeg)
            .unwrap();
        let degrees = |d: u32| Value::Rational(vec![(d, 1).into(), (30, 1).into(), (0, 1).into()]);
        let fields = [
            field(Tag::Make, text("Canon")),
            field(Tag::Model, text("EOS R6")),
            field(Tag::Orientation, Value::Short(vec![6])),
            field(Tag::DateTimeOriginal, text("2024:05:06 07:08:09")),
            field(Tag::MakerNote, Value::Undefined(vec![1; 64], 0)),
            field(Tag::GPSLatitudeRef, text("N")),
            field(Tag::GPSLatitude, degrees(52)),
            field(Tag::GPSLongitudeRef, text("E")),
            field(Tag::GPSLongitude, degrees(13)),
        ];
        let mut writer = Writer::new();
        fields.iter().for_each(|f| writer.push_field(f));
        writer.set_jpeg(b"thumbnail of the whole picture", In::THUMBNAIL);
        let mut tiff = Cursor::new(Vec::new());
        writer.write(&mut tiff, true).unwrap();
        std::fs::write(&path, with_exif(jpeg.into_inner(), &tiff.into_inner())).unwrap();
        path
    }

    fn crop() -> Edit {
        Edit::parse(r#"{"version":1,"geometry":{"crop":{"cx":0.5,"cy":0.5,"w":0.5,"h":0.5}}}"#)
            .unwrap()
    }

    #[test]
    fn a_copy_keeps_the_date_the_place_and_the_camera_and_leaves_the_original_alone() {
        let dir = folder("metadata");
        let path = photo(&dir);
        let original = std::fs::read(&path).unwrap();
        let copy = export(&path, &crop(), None).unwrap();
        assert_eq!(copy, dir.join("IMG 1-edited.jpg"));
        let info = info::image_info(&copy.to_string_lossy()).unwrap();
        assert_eq!(info.taken_at.as_deref(), Some("2024-05-06T07:08:09"));
        assert_eq!(info.camera_model.as_deref(), Some("EOS R6"));
        let gps = info.gps.unwrap();
        assert!((gps.lat - 52.5).abs() < 1e-6 && (gps.lon - 13.5).abs() < 1e-6);
        assert_eq!((info.width, info.height), (Some(40), Some(60)));
        let exif = info::read_exif_file(&copy).unwrap();
        let orientation = exif.get_field(Tag::Orientation, In::PRIMARY).unwrap();
        assert_eq!(orientation.value.get_uint(0), Some(1));
        assert!(exif.get_field(Tag::MakerNote, In::PRIMARY).is_none());
        assert!(exif.fields().all(|f| f.ifd_num == In::PRIMARY));
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[test]
    fn a_copy_never_replaces_a_file() {
        let dir = folder("names");
        let path = photo(&dir);
        std::fs::write(dir.join("IMG 1-edited.jpg"), b"mine").unwrap();
        let copy = export(&path, &crop(), None).unwrap();
        assert_eq!(copy, dir.join("IMG 1-edited-2.jpg"));
        assert_eq!(
            std::fs::read(dir.join("IMG 1-edited.jpg")).unwrap(),
            b"mine"
        );
        let taken = dir.join("taken.jpg");
        std::fs::write(&taken, b"theirs").unwrap();
        let error = move_to_free_name(&copy, &taken).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&taken).unwrap(), b"theirs");
        assert!(copy.is_file());
        let parts = std::fs::read_dir(&dir).unwrap().flatten();
        assert!(
            parts
                .map(|e| e.file_name())
                .all(|n| !n.to_string_lossy().starts_with('.'))
        );
    }

    #[test]
    fn copies_made_at_once_get_a_name_each() {
        let dir = folder("at-once");
        let path = photo(&dir);
        let copies: HashSet<PathBuf> = std::thread::scope(|scope| {
            let runs: Vec<_> = (0..4)
                .map(|_| scope.spawn(|| export(&path, &crop(), None).unwrap()))
                .collect();
            runs.into_iter().map(|r| r.join().unwrap()).collect()
        });
        assert_eq!(copies.len(), 4);
    }

    #[test]
    fn a_photo_that_changed_since_the_edit_is_not_exported() {
        let dir = folder("changed");
        let path = photo(&dir);
        let known = super::super::queue::file_identity(&path);
        assert!(export(&path, &crop(), known).is_ok());
        assert!(export(&path, &crop(), Some((1, 2))).is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
    }

    #[test]
    fn what_was_saved_next_to_the_photo_goes_into_the_copy() {
        let dir = folder("sidecar");
        let path = photo(&dir);
        let edits = Edits {
            rating: Some(4),
            caption: Some("Am See".into()),
            keywords: Some(vec!["Urlaub".into()]),
            taken_at: Some("2020-01-02T03:04:05".into()),
            location: Some(Some(LatLon { lat: 1.5, lon: 2.5 })),
        };
        xmp::files::write(&path.to_string_lossy(), &edits, xmp::files::Target::Sidecar).unwrap();
        let copy = export(&path, &crop(), None).unwrap();
        let info = info::image_info(&copy.to_string_lossy()).unwrap();
        assert_eq!(info.rating, Some(4));
        assert_eq!(info.caption.as_deref(), Some("Am See"));
        assert_eq!(info.keywords, ["Urlaub"]);
        assert!(info.taken_at.unwrap().starts_with("2020-01-02T03:04:05"));
        assert!((info.gps.unwrap().lat - 1.5).abs() < 1e-6);
    }
}
