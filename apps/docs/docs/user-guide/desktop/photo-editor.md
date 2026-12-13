---
title: "Editing photos"
description: "Crop, straighten and adjust photos in the desktop app, without a server. The original file is never changed, and Export a copy saves the edited photo as a new file."
sidebar_position: 1.5
---

<Since version="1.9.0" /> The desktop app has the web app's [photo editor](../editing-photos.md), with the same **Simple** and **Advanced** controls. It works on the files on your computer, without a server and without an internet connection.

![The photo editor in the desktop app: the photo on the left, the adjustment sliders on the right, and Save at the top](/img/shots/desktop/photo-editor.webp)

## Edit a photo {#edit-a-photo}

Open a photo and press `E`, or click **Edit** in the top bar. The controls, the history, the comparison and the keys are described in [Editing photos](../editing-photos.md#simple-mode). **Save** keeps the edit and goes back to the viewer.

You can edit every still picture the viewer shows, and RAW files. Videos can't be edited. Photos that are only on your server are edited in the web app.

## Your original stays as it is {#your-original-stays-as-it-is}

An edit is a list of settings kept in the app's database. The photo file is never changed. The viewer and the library show the edited picture, and the info panel says **Edited on this computer**.

Open the editor again to go on, or choose **Revert to original...** in its **⋮** menu to remove the edit.

While a photo has an edit:

- **Rotate** turns the edit, not the file.
- **Copy to clipboard** copies the edited picture.
- **Show in folder** shows the original file.
- The face boxes of your server are not drawn on it, because the edit may have moved the faces.

Other programs open the original, since the edit is only in this app.

## Export a copy {#export-a-copy}

**Export a copy** in the viewer's **⋮** menu saves the edited photo at full size as a new JPEG next to the original: `IMG_1.jpg` becomes `IMG_1-edited.jpg`, then `IMG_1-edited-2.jpg`. A file that is already there is never replaced.

The copy keeps the date, the location, the camera and the lens, and the caption, rating and keywords saved in the file or its sidecar. Details you keep **Only in this app** are not in it.

## When the file changes {#when-the-file-changes}

Saving a rating or another detail into the file, or renaming or moving the photo inside your library, keeps the edit.

When another program changes the photo, the app shows the changed photo without your edit. Open the editor and click **Use the earlier edit** to apply it to the new file.

## Photos that are also on your server {#photos-also-on-your-server}

Edits made here stay on this computer. LibrePhotos keeps showing the original, or the edit you made there, and the editor tells you so. Backup uploads the original file.

To have the edited photo on the server too, export a copy into a folder that is backed up, or make the edit in the web app.
