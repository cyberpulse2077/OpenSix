// The decoder's own workspace inside the worker. The decoder reads the game through an index of each archive that it builds itself (a scan that carves the zlib
// streams out of the archive, then a pass that reads each resource's name), kept as JSON files in a work folder. Its character, outfit, skin,
// vehicle, weapon and interior code reads those indexes, so the worker keeps the same work folder and runs that code as it is. The work folder is
// the host's (`%APPDATA%\OpenSix\game-index`).
use anyhow::{Context, Result};
use serde_json::{json, Value};
use game_core::{atomic::{self, DirLock, LOCK_NAME}, export::{Progress, Workspace}};
use std::{
    ffi::OsString,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicU64, Ordering}, Arc},
    time::Duration,
};

// The folder whose lock an index build holds. Its own folder, so that the lock never meets one that the decoder takes on a folder that it exports to.
fn build_lock_folder(work: &Path) -> PathBuf {
    work.join("build-lock")
}

// Takes the lock of the index build of a work folder, or says that another build holds it. It is the decoder's own folder lock: held on an open handle, so
// that the system drops it when the process ends, however it ends. Two builds of one work folder (two OpenSix windows, one left over from an earlier session)
// would scan the same archives twice, and the scan of `levels.rpf` has already run a machine out of memory once on its own.
fn lock_build(work: &Path) -> std::io::Result<Option<DirLock>> {
    match atomic::lock_dir_timeout(&build_lock_folder(work), Duration::ZERO) {
        Ok(lock) => Ok(Some(lock)),
        Err(error) if error.kind() == ErrorKind::WouldBlock => Ok(None),
        Err(error) => Err(error),
    }
}

// Is an index build of this work folder running (in any process)? Looks without creating the folder or the lock file.
pub fn building(work: &Path) -> bool {
    let folder = build_lock_folder(work);
    if !folder.join(LOCK_NAME).exists() {
        return false;
    }
    matches!(lock_build(work), Ok(None))
}

// `--game-index <game folder> <work folder> <archive id>...`: builds (or reuses) the indexes and runs the name pass, one JSON line of progress at
// most every half percent, and a last line `{"state":"done"}`. When another process is already building the same work folder it prints
// `{"state":"busy"}` and ends, doing nothing.
pub fn index(args: Vec<OsString>) -> Result<()> {
    let mut args = args.into_iter();
    let game = PathBuf::from(args.next().context("Missing game folder")?);
    let work = PathBuf::from(args.next().context("Missing work folder")?);
    let Some(_build) = lock_build(&work).context("Could not lock the work folder")? else {
        println!("{}", json!({"state": "busy"}));
        return Ok(());
    };
    let ids: Vec<String> = args.map(|argument| argument.to_string_lossy().into_owned()).collect();
    let ids_include_levels = ids.iter().any(|id| id.starts_with("levels"));
    let indexed_levels = ids_include_levels || Workspace::new(&game, &work).resolve("levels.rpf").map(|archive| Workspace::new(&game, &work).is_indexed(&archive)).unwrap_or(false);
    // The scan of a big archive reads large resources on every core at once; on a machine that is doing other things its memory runs out (an allocation
    // fails and the process stops). Six at a time.
    let _ = rayon::ThreadPoolBuilder::new().num_threads(std::thread::available_parallelism().map_or(4, |n| n.get().min(6))).build_global();
    let workspace = Workspace::new(&game, &work);
    std::fs::create_dir_all(workspace.index_dir())?;
    for id in ids {
        let archive = workspace.resolve(&id)?;
        let name = archive.id.clone();
        let last = Arc::new(AtomicU64::new(u64::MAX));
        let progress: Progress = Arc::new(move |stage, done, total| {
            let step = if total == 0 { 0 } else { done * 200 / total };
            let key = (stage.len() as u64) << 32 | step;
            if last.swap(key, Ordering::Relaxed) != key {
                println!("{}", json!({"state": "running", "archive": name, "stage": stage, "done": done, "total": total}));
            }
        });
        let (index, outcome) = workspace.ensure_index_report(&archive, false, true, progress)?;
        println!("{}", json!({"state": "indexed", "archive": archive.id, "entries": index.entries.len(), "summary": outcome.summary()}));
    }
    // The table that says which materials use which textures: the decoder finds the drawable of a wardrobe item through the item's textures.
    if !game_core::texusers::path(&workspace).exists() {
        let selection = game_core::texusers::archives(&workspace, &["packs.rpf".to_string()])?;
        let last = Arc::new(AtomicU64::new(u64::MAX));
        let progress: Progress = Arc::new(move |stage, done, total| {
            let step = if total == 0 { 0 } else { done * 200 / total };
            let key = (stage.len() as u64) << 32 | step;
            if last.swap(key, Ordering::Relaxed) != key {
                println!("{}", json!({"state": "running", "archive": "texture users", "stage": stage, "done": done, "total": total}));
            }
        });
        game_core::texusers::build(&workspace, &selection, progress)?;
        println!("{}", json!({"state": "indexed", "archive": "texture users"}));
    }
    // The names of the hashes in the game's data (fields, structs, models, rooms), from the install's text, XML and string tables: The decoder's weapon catalog
    // reads the weapon family files by their field names, and its interior export names rooms and entity sets with them.
    if !names_path(&workspace).exists() {
        println!("{}", json!({"state": "running", "archive": "names", "stage": "names", "done": 0, "total": 1}));
        game_core::names::build(&workspace.game, &workspace.index_dir(), &workspace.work)?;
        println!("{}", json!({"state": "indexed", "archive": "names"}));
    }
    // The vehicles of the game (model info, configurations, paint palettes: `vehicles.json`) and the licence plate designs, which the vehicle export reads: built once.
    if indexed_levels && !vehicle_data_path(&workspace).exists() {
        println!("{}", json!({"state": "running", "archive": "vehicles", "stage": "vehicle data", "done": 0, "total": 1}));
        game_core::vehicles::build(&workspace, &workspace.work)?;
        let _ = game_core::vehplates::load_catalog_cached(&workspace);
        println!("{}", json!({"state": "indexed", "archive": "vehicles"}));
    }
    // Which of the map files of `levels.rpf` hold interiors: The decoder's catalog of interiors reads this table instead of every map file (about 100 times faster).
    if ids_include_levels && !workspace.index_dir().join("interior_entities.jsonl").exists() {
        let archive = workspace.resolve("levels.rpf")?;
        let index = workspace.load_index(&archive)?;
        let metas: Vec<_> = index.entries.iter().filter(|e| e.kind == game_core::classify::Kind::Resource && e.sub == "7a").collect();
        let last = Arc::new(AtomicU64::new(u64::MAX));
        let progress: Progress = Arc::new(move |_, done, total| {
            let step = if total == 0 { 0 } else { done * 200 / total };
            if last.swap(step, Ordering::Relaxed) != step {
                println!("{}", json!({"state": "running", "archive": "interiors", "stage": "map files", "done": done, "total": total}));
            }
        });
        // Every map file is read whole and parsed: with all the cores at once the largest ones can exhaust the memory of a machine that is doing other things.
        rayon::ThreadPoolBuilder::new().num_threads(4).build()?.install(|| game_core::interiorents::build(&workspace, &archive, &metas, progress))?;
        println!("{}", json!({"state": "indexed", "archive": "interiors"}));
    }
    println!("{}", json!({"state": "done"}));
    Ok(())
}

pub fn vehicle_data_path(workspace: &Workspace) -> PathBuf {
    workspace.work.join("vehicles").join("vehicles.json")
}

pub fn names_path(workspace: &Workspace) -> PathBuf {
    workspace.work.join("names").join("names.json")
}

// The workspace of a job: the game folder and the work folder.
pub fn workspace(game: &Path, work: &Path) -> Workspace {
    Workspace::new(game, work)
}

pub fn status(game: &Path, work: &Path, ids: &[String]) -> Result<Value> {
    let workspace = workspace(game, work);
    let mut list = Vec::new();
    for id in ids {
        let archive = workspace.resolve(id)?;
        list.push(json!({"archive": archive.id, "indexed": workspace.is_indexed(&archive)}));
    }
    Ok(json!({"type": "gameStatus", "building": building(work), "archives": list, "textureUsers": game_core::texusers::path(&workspace).exists(), "names": names_path(&workspace).exists(), "vehicleData": vehicle_data_path(&workspace).exists(), "interiorEntities": workspace.index_dir().join("interior_entities.jsonl").exists()}))
}

// The look of a character: its outfits and the parts of each (the decoder's `ped-look`), as JSON.
pub fn look(game: &Path, work: &Path, model: &str) -> Result<Value> {
    let workspace = workspace(game, work);
    let archive = workspace.resolve("packs.rpf")?;
    let index = workspace.load_index(&archive)?;
    let look = game_core::pedlook::look(&workspace.game, &archive, &index, model).map_err(|e| anyhow::anyhow!(e))?;
    Ok(json!({"type": "gameLook", "look": look}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("opensix_game_work_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        path
    }

    #[test]
    fn one_build_holds_a_work_folder_and_the_others_see_it() {
        let work = folder("lock");
        // Nothing has built here: nothing is reported, and looking creates nothing.
        assert!(!building(&work));
        assert!(!work.exists());
        let first = lock_build(&work).unwrap();
        assert!(first.is_some());
        // While the first holds it, a second build gets nothing (it would print "busy" and end) and a look sees a build.
        assert!(lock_build(&work).unwrap().is_none());
        assert!(building(&work));
        // The lock ends with the holder; a build after it can take the folder, and a look finds none.
        drop(first);
        assert!(!building(&work));
        let again = lock_build(&work).unwrap();
        assert!(again.is_some());
        drop(again);
        let _ = std::fs::remove_dir_all(&work);
    }

    #[test]
    fn the_build_lock_is_not_the_lock_of_an_export_folder() {
        // The decoder locks the folder that it exports to; a build must never hold that one (an export into the work folder would wait for it).
        let work = folder("own");
        let _build = lock_build(&work).unwrap().unwrap();
        let export = atomic::lock_dir_timeout(&work, Duration::ZERO).unwrap();
        drop(export);
        let _ = std::fs::remove_dir_all(&work);
    }
}
