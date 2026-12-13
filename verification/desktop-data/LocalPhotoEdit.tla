--------------------------- MODULE LocalPhotoEdit ---------------------------
(* A photo edit kept on this computer                                        *)
(* (packages/local-db/src/queries/local-photo-edits.ts and the triggers of   *)
(* migration 0021_local_photo_edit) against files that change, move, go and  *)
(* come back, the library index that sees it later, the app's own metadata   *)
(* writes, and a wipe and rebuild of the database.                           *)
(* disk: the file at each path. A file is <<picture, revision>>: the app's   *)
(* metadata write gives the same picture another size and mtime; any other   *)
(* program's change is another picture. rev: each picture's revision.        *)
(* row: local_asset by id (the path, or path#hex when that id is taken),     *)
(* with its path, file and whether it is in a library folder. edit:          *)
(* local_photo_edit as <<asset id, file snapshot, recipe>>; Gone stands for  *)
(* a '~' || id || '#' || hex id. An edit is shown on a file only while the   *)
(* row and the file on disk are its snapshot (withShownEdits).               *)
(* editor: the photo the editor is open on and the file it was opened with.  *)
(* wanted: the recipe the person last saved for each picture (ghost).        *)
(* Code:                                                                     *)
(*  Open, Save, Revert  openPictureEdit, savePictureEdit, revertPictureEdit  *)
(*                      (apps/desktop/src/edits/pictureEdits.ts) in the      *)
(*                      photo lane: look at the file on disk, then           *)
(*                      saveLocalPhotoEdit, one transaction that writes only *)
(*                      when the row still has the file the editor opened;   *)
(*                      edits of that file with no row, or whose path has no *)
(*                      file now, are dropped (dropStrays). Saving on a      *)
(*                      photo whose edit was for another file replaces it.   *)
(*  AppWrite            keepingPictureEdit around writeMetadata and          *)
(*                      rotateFile, in the index's lane, so no index step    *)
(*                      runs in between; followLocalPhotoEdit then gives the *)
(*                      row and the edit the new size and mtime; an edit of  *)
(*                      the file whose path has no file now comes along      *)
(*  OpenLoose           upsertLooseFile: a row outside the library           *)
(*  IndexNew, IndexBack upsertWalkedFiles: triggers local_photo_edit_reused  *)
(*                      and local_photo_edit_back                            *)
(*  IndexChange         upsertWalkedFiles on a known path: trigger           *)
(*                      local_photo_edit_changed                             *)
(*  IndexGone           removeLocalPaths: trigger local_photo_edit_moved     *)
(*  IndexRename         renameLocalPaths; a row at the target leaves first   *)
(*  Wipe                wipeAndRebuild keeps local_photo_edit, drops rows    *)
(* Left out: the app closing between that write and that update, which       *)
(* leaves the edit kept but not shown; two files with the same size, mtime   *)
(* and md5; and another program changing, moving or deleting an edited file  *)
(* outside the library, which nothing watches: its edit stays with the path. *)
EXTENDS FiniteSets, Integers
CONSTANTS Paths, Pics, Recipes, None, Gone,
          StampShown, SaveCheck, FollowWrites, Successor, Reattach, IdCheck, DropDetached

Files == Pics \X {0, 1}
Ids == Paths \X {0, 1}
NoRow == [path |-> None, file |-> None, lib |-> FALSE]
NoEditor == [id |-> None, file |-> None]

VARIABLES disk, rev, row, libOn, edit, editor, wanted
vars == <<disk, rev, row, libOn, edit, editor, wanted>>

Live(id) == id \in Ids /\ row[id].path # None
InLib(id) == Live(id) /\ row[id].lib
Current(e) == Live(e[1]) /\ row[e[1]].file = e[2]
Shown(e) == Live(e[1]) /\ row[e[1]].file = e[2] /\ disk[row[e[1]].path] # None /\ (StampShown => disk[row[e[1]].path] = e[2])
OnDisk(pic) == \E p \in Paths : disk[p] # None /\ disk[p][1] = pic
RowAt(p) == {id \in Ids : row[id].path = p}

TypeOK == /\ disk \in [Paths -> Files \cup {None}]
          /\ rev \in [Pics -> {0, 1}]
          /\ row \in [Ids -> [path : Paths \cup {None}, file : Files \cup {None}, lib : BOOLEAN]]
          /\ libOn \in BOOLEAN
          /\ edit \subseteq ((Ids \cup {Gone}) \X Files \X Recipes)
          /\ editor \in [id : Ids \cup {None}, file : Files \cup {None}]
          /\ wanted \in [Pics -> Recipes \cup {None}]

Init == /\ disk \in [Paths -> {<<pic, 0>> : pic \in Pics} \cup {None}]
        /\ \A p, q \in Paths : p # q /\ disk[p] # None => disk[p] # disk[q]
        /\ rev = [pic \in Pics |-> 0] /\ row = [id \in Ids |-> NoRow] /\ libOn = TRUE
        /\ edit = {} /\ editor = NoEditor
        /\ wanted = [pic \in Pics |-> None]

EditedLoose(p) == \E id \in RowAt(p) : ~row[id].lib /\ \E e \in edit : e[1] = id
Put(p, pic) == /\ ~OnDisk(pic) /\ ~EditedLoose(p) /\ disk' = [disk EXCEPT ![p] = <<pic, rev[pic]>>]
               /\ UNCHANGED <<rev, row, libOn, edit, editor, wanted>>
Erase(p) == /\ disk[p] # None /\ ~EditedLoose(p) /\ disk' = [disk EXCEPT ![p] = None]
            /\ UNCHANGED <<rev, row, libOn, edit, editor, wanted>>
Move(p, q) == /\ p # q /\ disk[p] # None /\ ~EditedLoose(p) /\ ~EditedLoose(q)
              /\ disk' = [disk EXCEPT ![q] = disk[p], ![p] = None]
              /\ UNCHANGED <<rev, row, libOn, edit, editor, wanted>>

Open(id) == /\ editor = NoEditor /\ Live(id)
            /\ editor' = [id |-> id, file |-> row[id].file]
            /\ UNCHANGED <<disk, rev, row, libOn, edit, wanted>>
Close == /\ editor # NoEditor /\ editor' = NoEditor
         /\ UNCHANGED <<disk, rev, row, libOn, edit, wanted>>

There(e) == Live(e[1]) /\ row[e[1]].file = e[2] /\ disk[row[e[1]].path] = e[2]
Others(id, f) == {e \in edit : e[1] # id /\ ~(DropDetached /\ e[2] = f /\ ~There(e))}

Save(r) ==
  LET id == editor.id
      f == IF SaveCheck THEN editor.file ELSE row[id].file
      before == {e \in edit : e[1] = id} IN
  /\ editor # NoEditor /\ Live(id)
  /\ (SaveCheck => row[id].file = editor.file /\ disk[row[id].path] = editor.file)
  /\ edit' = Others(id, f) \cup {<<id, f, r>>}
  /\ wanted' = [pic \in Pics |-> IF pic = editor.file[1] THEN r
                                 ELSE IF \E e \in before : e[2][1] = pic THEN None ELSE wanted[pic]]
  /\ editor' = NoEditor
  /\ UNCHANGED <<disk, rev, row, libOn>>

Revert(id) ==
  /\ editor = NoEditor /\ \E e \in edit : e[1] = id
  /\ LET e == CHOOSE e \in edit : e[1] = id IN
     /\ edit' = Others(id, e[2])
     /\ wanted' = [wanted EXCEPT ![e[2][1]] = None]
  /\ UNCHANGED <<disk, rev, row, libOn, editor>>

AppWrite(id) ==
  /\ Live(id) /\ disk[row[id].path] = row[id].file /\ row[id].file[2] = 0
  /\ LET f == row[id].file
         g == <<f[1], 1>>
         strays == {e \in edit : e[2] = f /\ ~There(e)}
         adopted == IF strays = {} \/ \E e \in edit : e[1] = id /\ e[2] = f THEN {}
                    ELSE {<<id, f, e[3]>> : e \in {CHOOSE e \in strays : TRUE}}
         now == IF adopted = {} THEN edit ELSE Others(id, f) \cup adopted IN
     /\ disk' = [disk EXCEPT ![row[id].path] = g] /\ rev' = [rev EXCEPT ![f[1]] = 1]
     /\ row' = [row EXCEPT ![id].file = g]
     /\ edit' = IF FollowWrites THEN {IF e[1] = id /\ e[2] = f THEN <<id, g, e[3]>> ELSE e : e \in now} ELSE Detach(id, g, edit)
  /\ UNCHANGED <<libOn, editor, wanted>>

Free(id, now) == ~\E e \in now : e[1] = id
Detach(id, f, now) == {IF IdCheck /\ e[1] = id /\ e[2] # f THEN <<Gone, e[2], e[3]>> ELSE e : e \in now}
HandOver(f, now, rows) ==
  LET lost == {e \in now : e[2] = f /\ (e[1] = Gone \/ rows[e[1]].path = None)}
      heirs == {n \in Ids : rows[n].lib /\ rows[n].file = f /\ Free(n, now)} IN
  IF Successor /\ lost # {} /\ heirs # {}
  THEN {(now \ {e}) \cup {<<n, e[2], e[3]>>} : e \in lost, n \in heirs}
  ELSE {now}
Attach(id, f, now, rows) ==
  LET away == {e \in now : e[2] = f /\ e[1] # id /\ ~(e[1] \in Ids /\ rows[e[1]].lib)} IN
  IF Reattach /\ rows[id].lib /\ Free(id, now) /\ away # {}
  THEN {(now \ {e}) \cup {<<id, e[2], e[3]>>} : e \in away}
  ELSE {now}

Insert(p, lib) ==
  /\ disk[p] # None /\ RowAt(p) = {}
  /\ \E k \in {0, 1} : ~Live(<<p, k>>)
  /\ LET id == IF ~Live(<<p, 0>>) THEN <<p, 0>> ELSE <<p, 1>>
         rows == [row EXCEPT ![id] = [path |-> p, file |-> disk[p], lib |-> lib]] IN
     row' = rows /\ edit' \in Attach(id, disk[p], Detach(id, disk[p], edit), rows)
  /\ UNCHANGED <<disk, rev, libOn, editor, wanted>>
OpenLoose(p) == Insert(p, FALSE)
IndexNew(p) == libOn /\ Insert(p, TRUE)

Change(id, f, lib) ==
  LET rows == [row EXCEPT ![id] = [@ EXCEPT !.file = f, !.lib = lib]] IN
  /\ row' = rows
  /\ edit' \in UNION {Attach(id, f, now, rows) : now \in HandOver(row[id].file, Detach(id, f, edit), rows)}
  /\ UNCHANGED <<disk, rev, libOn, editor, wanted>>
IndexBack(p) == /\ libOn /\ disk[p] # None
                /\ \E id \in RowAt(p) : ~row[id].lib /\ Change(id, disk[p], TRUE)
IndexChange(p) == /\ disk[p] # None
                  /\ \E id \in RowAt(p) : row[id].file # disk[p] /\ Change(id, disk[p], row[id].lib)

Leave(id, rows) == row' = rows /\ edit' \in HandOver(row[id].file, edit, rows)
IndexGone(p) ==
  /\ disk[p] = None
  /\ \E id \in RowAt(p) : Leave(id, [row EXCEPT ![id] = NoRow])
  /\ UNCHANGED <<disk, rev, libOn, editor, wanted>>

IndexRename(p, q) ==
  /\ p # q /\ disk[p] = None /\ disk[q] # None
  /\ \E id \in RowAt(p) :
       /\ row[id].lib /\ row[id].file = disk[q]
       /\ LET renamed == [row EXCEPT ![id].path = q] IN
          IF RowAt(q) # {}
          THEN \E t \in RowAt(q) : Leave(t, [renamed EXCEPT ![t] = NoRow])
          ELSE row' = renamed /\ UNCHANGED edit
  /\ UNCHANGED <<disk, rev, libOn, editor, wanted>>

Wipe == /\ row' = [id \in Ids |-> NoRow] /\ editor = NoEditor
        /\ UNCHANGED <<disk, rev, libOn, edit, editor, wanted>>
RemoveFolder == /\ libOn /\ libOn' = FALSE
                /\ row' = [id \in Ids |-> IF row[id].lib THEN NoRow ELSE row[id]]
                /\ UNCHANGED <<disk, rev, edit, editor, wanted>>
AddFolder == /\ ~libOn /\ libOn' = TRUE
             /\ UNCHANGED <<disk, rev, row, edit, editor, wanted>>

Next == \/ \E p \in Paths, pic \in Pics : Put(p, pic)
        \/ \E p \in Paths : Erase(p) \/ OpenLoose(p) \/ IndexNew(p) \/ IndexBack(p) \/ IndexChange(p) \/ IndexGone(p)
        \/ \E p, q \in Paths : Move(p, q) \/ IndexRename(p, q)
        \/ \E id \in Ids : Open(id) \/ Revert(id) \/ AppWrite(id)
        \/ \E r \in Recipes : Save(r)
        \/ Close \/ Wipe \/ RemoveFolder \/ AddFolder
Spec == Init /\ [][Next]_vars

Settled == /\ libOn
           /\ \A id \in Ids : Live(id) => row[id].lib /\ disk[row[id].path] = row[id].file
           /\ \A p \in Paths : disk[p] # None => RowAt(p) # {}

OneEditPerPhoto == \A e, g \in edit : e[1] = g[1] /\ e[1] \in Ids => e = g
RightPicture == \A e \in edit : Shown(e) => wanted[disk[row[e[1]].path][1]] = e[3]
Kept == Settled => \A pic \in Pics : wanted[pic] # None /\ OnDisk(pic) =>
                     \E e \in edit : Current(e) /\ e[2][1] = pic
=============================================================================
