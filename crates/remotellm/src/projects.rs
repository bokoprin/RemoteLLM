use crate::error::Problem;
use crate::store::{is_active_state, Store};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf, MAIN_SEPARATOR};
use tokio::process::Command;
use uuid::Uuid;

pub fn canonical_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

pub fn contains(parent: &str, child: &str) -> bool {
    let p = canonical_key(parent);
    let c = canonical_key(child);
    if p == c {
        return true;
    }
    let sep = MAIN_SEPARATOR;
    if p.ends_with(sep) {
        c.starts_with(&p)
    } else {
        c.starts_with(&format!("{p}{sep}"))
    }
}

pub fn safe_directory(raw: &str) -> Result<String, Problem> {
    let path = Path::new(raw);
    if !path.is_absolute()
        || raw.contains('\0')
        || raw.split(['/', '\\']).any(|part| part == ".." || part == ".")
    {
        return Err(Problem::bad_request("実在するローカル絶対パスを指定してください。"));
    }

    let mut current = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => current.push(p.as_os_str()),
            Component::RootDir => current.push(comp.as_os_str()),
            Component::Normal(part) => {
                if cfg!(windows) {
                    let s = part.to_string_lossy();
                    if s.ends_with(':') || s.ends_with('.') || s.ends_with(' ') || s.contains(':') {
                        return Err(Problem::bad_request(
                            "フォルダが存在しないか、リンクまたはジャンクションを含んでいます。",
                        ));
                    }
                }
                current.push(part);
                let meta = fs::symlink_metadata(&current).map_err(|_| {
                    Problem::bad_request(
                        "フォルダが存在しないか、リンクまたはジャンクションを含んでいます。",
                    )
                })?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(Problem::bad_request(
                        "フォルダが存在しないか、リンクまたはジャンクションを含んでいます。",
                    ));
                }
            }
            _ => {
                return Err(Problem::bad_request("実在するローカル絶対パスを指定してください。"));
            }
        }
    }

    let real = fs::canonicalize(&current).map_err(|_| {
        Problem::bad_request("フォルダが存在しないか、リンクまたはジャンクションを含んでいます。")
    })?;
    let real_str = real.to_string_lossy().to_string();
    #[cfg(windows)]
    let real_str = real_str.strip_prefix(r"\\?\").unwrap_or(&real_str).to_string();
    Ok(real_str)
}

pub fn ensure_directory(raw: &str) -> Result<String, Problem> {
    let path = Path::new(raw);
    if !path.is_absolute()
        || raw.contains('\0')
        || raw.split(['/', '\\']).any(|part| part == ".." || part == ".")
    {
        return Err(Problem::bad_request("実在するローカル絶対パスを指定してください。"));
    }
    if path.exists() {
        return safe_directory(raw);
    }
    let mut existing = path.to_path_buf();
    let mut missing = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|n| n.to_os_string()) else {
            return Err(Problem::bad_request("実在するローカル絶対パスを指定してください。"));
        };
        missing.push(name);
        let Some(parent) = existing.parent() else {
            return Err(Problem::bad_request("実在するローカル絶対パスを指定してください。"));
        };
        existing = parent.to_path_buf();
    }
    let mut base = PathBuf::from(safe_directory(&existing.to_string_lossy())?);
    for part in missing.into_iter().rev() {
        base.push(&part);
        fs::create_dir(&base).map_err(|_| Problem::forbidden("この場所にフォルダを作成できません。"))?;
    }
    safe_directory(&base.to_string_lossy())
}

pub fn project_folder_name(raw: Option<&str>) -> Result<String, Problem> {
    let value = raw.unwrap_or("").trim();
    let invalid_chars = value.bytes().any(|b| {
        b < 0x20 || matches!(b, b'<' | b'>' | b':' | b'"' | b'/' | b'\\' | b'|' | b'?' | b'*')
    });
    let upper = value.to_ascii_uppercase();
    let base = upper.split('.').next().unwrap_or("").trim_end();
    let reserved = matches!(
        base,
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CONIN$"
            | "CONOUT$"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) || value.contains('¹')
        || value.contains('²')
        || value.contains('³');

    if value.is_empty()
        || value.chars().count() > 80
        || value.starts_with('.')
        || value.ends_with('.')
        || invalid_chars
        || reserved
    {
        return Err(Problem::bad_request(
            "Windows で使用できるフォルダ名を80文字以内で入力してください。",
        ));
    }
    Ok(value.to_string())
}

pub fn create_project_directory(parent: &str, name: &str) -> Result<String, Problem> {
    let safe_parent = safe_directory(parent)?;
    let valid_name = project_folder_name(Some(name))?;
    let target = Path::new(&safe_parent).join(&valid_name);
    fs::create_dir(&target).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => {
            Problem::conflict("同じ名前のフォルダまたはファイルがあります。")
        }
        std::io::ErrorKind::PermissionDenied => {
            Problem::forbidden("この場所にフォルダを作成できません。")
        }
        _ => Problem::internal("フォルダを作成できませんでした。"),
    })?;
    Ok(target.to_string_lossy().to_string())
}

pub fn remote_project_directory(
    configured_root: &Path,
    relative: &str,
) -> Result<(String, String), Problem> {
    if relative.len() > 1024 {
        return Err(Problem::bad_request("プロジェクトフォルダの相対パスが無効です。"));
    }
    if !relative.is_empty() {
        for part in relative.split('/') {
            if part.is_empty()
                || part.starts_with('.')
                || part.bytes().any(|b| {
                    b < 0x20 || matches!(b, b'<' | b'>' | b':' | b'"' | b'\\' | b'|' | b'?' | b'*')
                })
            {
                return Err(Problem::bad_request("プロジェクトフォルダの相対パスが無効です。"));
            }
        }
    }
    let root = safe_directory(&configured_root.to_string_lossy())?;
    let joined = if relative.is_empty() {
        PathBuf::from(&root)
    } else {
        Path::new(&root).join(relative)
    };
    let folder = safe_directory(&joined.to_string_lossy())?;
    if !contains(&root, &folder) {
        return Err(Problem::forbidden("設定されたプロジェクトフォルダ内を指定してください。"));
    }
    Ok((root, folder))
}

async fn run_git(cwd: &str, args: &[&str], overrides: &[String]) -> Result<Vec<u8>, (Option<i32>, String)> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" });
    for k in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_EXTERNAL_DIFF",
    ] {
        cmd.env_remove(k);
    }
    cmd.args([
        "--no-pager",
        "-c",
        "core.quotePath=false",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
    ]);
    for o in overrides {
        cmd.arg(o);
    }
    cmd.args(args);
    let output = tokio::time::timeout(std::time::Duration::from_secs(12), cmd.output())
        .await
        .map_err(|_| (None, "timeout".to_string()))?
        .map_err(|e| (None, e.to_string()))?;
    if !output.status.success() {
        return Err((
            output.status.code(),
            String::from_utf8_lossy(&output.stderr).to_string(),
        ));
    }
    Ok(output.stdout)
}

pub async fn tree_root(cwd: &str) -> Result<Option<String>, Problem> {
    match run_git(cwd, &["rev-parse", "--show-toplevel"], &[]).await {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out).trim_end().to_string();
            let root = safe_directory(&text)
                .map_err(|_| Problem::conflict("Git の作業ツリーを確認できません。"))?;
            if !contains(&root, cwd) {
                return Err(Problem::conflict("Git の作業ツリーを確認できません。"));
            }
            Ok(Some(root))
        }
        Err((_, stderr)) if stderr.to_ascii_lowercase().contains("not a git repository") => Ok(None),
        Err(_) => Err(Problem::conflict("Git の作業ツリーを確認できません。")),
    }
}

pub async fn list_project_folders(
    store: &Store,
    configured_root: &Path,
    relative: &str,
) -> Result<Value, Problem> {
    let (root, folder) = remote_project_directory(configured_root, relative)?;
    let worktree = tree_root(&folder).await?;
    let rd = fs::read_dir(&folder)
        .map_err(|_| Problem::forbidden("フォルダの一覧を取得できません。"))?;

    let mut project_map: HashMap<String, Value> = HashMap::new();
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare_cached("SELECT id,name,path FROM projects WHERE removed=0")
            .unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .unwrap();
        for row in rows.flatten() {
            project_map.insert(canonical_key(&row.2), json!({ "id": row.0, "name": row.1 }));
        }
    });

    let mut dirs: Vec<String> = Vec::new();
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if ft.is_dir() && !ft.is_symlink() && !name.starts_with('.') {
            dirs.push(name);
        }
    }
    dirs.sort();

    let folders: Vec<Value> = dirs
        .into_iter()
        .map(|name| {
            let full = Path::new(&folder).join(&name).to_string_lossy().to_string();
            let proj = project_map.get(&canonical_key(&full)).cloned().unwrap_or(Value::Null);
            json!({ "name": name, "project": proj })
        })
        .collect();

    let inside_worktree = worktree
        .as_deref()
        .map(|w| canonical_key(w) != canonical_key(&folder))
        .unwrap_or(false);

    Ok(json!({
        "root": root,
        "folders": folders,
        "project": project_map.get(&canonical_key(&folder)).cloned().unwrap_or(Value::Null),
        "canCreate": worktree.is_none(),
        "canRegister": !relative.is_empty() && !inside_worktree,
        "insideWorktree": inside_worktree,
    }))
}

pub fn register_project(
    store: &Store,
    path: &str,
    root: &str,
    raw_name: &str,
) -> Result<String, Problem> {
    let fallback = Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let name = if raw_name.trim().is_empty() {
        fallback.trim()
    } else {
        raw_name.trim()
    };
    if name.is_empty() || name.chars().count() > 120 {
        return Err(Problem::bad_request("プロジェクト名の長さが無効です。"));
    }

    let target_key = canonical_key(path);
    let existing: Option<(String, String, i64)> = store.with_conn(|conn| {
        let mut stmt = conn
            .prepare_cached("SELECT id,path,root,removed FROM projects")
            .unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .unwrap();
        for row in rows.flatten() {
            if canonical_key(&row.1) == target_key {
                return Some((row.0, row.2, row.3));
            }
        }
        None
    });

    if let Some((prev_id, prev_root, removed)) = existing {
        if removed == 0 {
            return Err(Problem::conflict("同じフォルダは登録済みです。"));
        }
        if canonical_key(&prev_root) != canonical_key(root) {
            return Err(Problem::conflict("以前登録した作業ツリーと一致しません。"));
        }
        store.with_conn(|conn| {
            let _ = conn
                .prepare_cached("UPDATE projects SET removed=0,name=? WHERE id=?")
                .unwrap()
                .execute(params![name, &prev_id]);
        });
        store.bump_version();
        return Ok(prev_id);
    }

    let id = Uuid::new_v4().to_string();
    store.with_conn(|conn| {
        let _ = conn
            .prepare_cached("INSERT INTO projects(id,name,path,root) VALUES (?,?,?,?)")
            .unwrap()
            .execute(params![&id, name, path, root]);
    });
    store.bump_version();
    Ok(id)
}

pub fn remove_project(store: &Store, id: &str) -> Result<(), Problem> {
    let exists: Option<String> = store.with_conn(|conn| {
        conn.prepare_cached("SELECT id FROM projects WHERE id=? AND removed=0")
            .unwrap()
            .query_row(params![id], |r| r.get(0))
            .optional()
            .unwrap_or(None)
    });
    if exists.is_none() {
        return Err(Problem::not_found("プロジェクトが見つかりません。"));
    }
    let blocked: bool = store.with_conn(|conn| {
        let mut stmt = conn
            .prepare_cached("SELECT state,unresolved FROM sessions WHERE project=?")
            .unwrap();
        stmt.query_map(params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .unwrap()
            .flatten()
            .any(|(st, unr)| is_active_state(&st) || unr != 0)
    });
    if blocked {
        return Err(Problem::conflict(
            "プロジェクト内に実行中または確認が必要なセッションがあります。",
        ));
    }
    store.with_conn(|conn| {
        let _ = conn
            .prepare_cached("UPDATE projects SET removed=1 WHERE id=?")
            .unwrap()
            .execute(params![id]);
    });
    store.bump_version();
    store.notify_all_sessions();
    Ok(())
}

fn untracked_preview(root: &str, rel: &str) -> Option<String> {
    let mut current = PathBuf::from(root);
    for part in rel.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains('\\') || part.contains(':') {
            return None;
        }
        current.push(part);
        let meta = fs::symlink_metadata(&current).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
    }
    let meta = fs::symlink_metadata(&current).ok()?;
    if !meta.is_file() || meta.len() > 48 * 1024 {
        return None;
    }
    let real = fs::canonicalize(&current).ok()?;
    if !real.starts_with(fs::canonicalize(root).ok()?) {
        return None;
    }
    let mut file = fs::File::open(&current).ok()?;
    let mut buf = vec![0u8; 48 * 1024 + 1];
    let n = file.read(&mut buf).ok()?;
    if n >= buf.len() || buf[..n].contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(&buf[..n]).ok()?;
    let lines: Vec<String> = text.split('\n').map(|l| format!("+{}", l.trim_end_matches('\r'))).collect();
    Some(lines.join("\n"))
}

pub async fn review(cwd: &str) -> Result<Value, Problem> {
    let cwd = safe_directory(cwd)?;
    let Some(root) = tree_root(&cwd).await? else {
        return Ok(json!({
            "kind": "none",
            "message": "Git 未使用です。編集・実行結果は会話とツールログで確認できます。"
        }));
    };

    let base = match run_git(&root, &["rev-parse", "--verify", "HEAD"], &[]).await {
        Ok(_) => "HEAD",
        Err((Some(128), _)) => "index",
        Err(_) => return Err(Problem::conflict("Git の比較基準を確認できません。")),
    };

    let mut diff_args = vec![
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--ignore-submodules=all",
    ];
    let mut ns_args = diff_args.clone();
    ns_args.extend(["--name-status", "-z"]);
    if base == "HEAD" {
        ns_args.push("HEAD");
        diff_args.push("HEAD");
    }
    ns_args.extend(["--", "."]);
    diff_args.extend(["--", "."]);

    let (ns_out, ls_out, diff_out) = tokio::join!(
        run_git(&cwd, &ns_args, &[]),
        run_git(&cwd, &["ls-files", "--others", "--exclude-standard", "-z", "--", "."], &[]),
        run_git(&cwd, &diff_args, &[]),
    );

    let ns_bytes = ns_out.map_err(|_| Problem::conflict("Git 差分を読み取れませんでした。"))?;
    let ls_bytes = ls_out.map_err(|_| Problem::conflict("Git 差分を読み取れませんでした。"))?;
    let diff_str = diff_out
        .ok()
        .filter(|b| b.len() <= 512 * 1024)
        .map(|b| String::from_utf8_lossy(&b).to_string());

    let mut files: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let ns_parts: Vec<&str> = ns_bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .filter_map(|s| std::str::from_utf8(s).ok())
        .collect();
    for pair in ns_parts.chunks_exact(2) {
        let status = pair[0];
        let path = pair[1];
        if seen.insert(path.to_string()) && files.len() < 250 {
            files.push(json!({ "status": status, "path": path }));
        }
    }

    let mut preview_count = 0usize;
    let untracked: Vec<&str> = ls_bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .filter_map(|s| std::str::from_utf8(s).ok())
        .collect();
    for path in &untracked {
        if files.len() >= 250 {
            break;
        }
        if seen.insert((*path).to_string()) {
            let patch = if preview_count < 6 {
                preview_count += 1;
                untracked_preview(&cwd, path)
            } else {
                None
            };
            files.push(json!({ "status": "A?", "path": path, "patch": patch }));
        }
    }

    Ok(json!({
        "kind": "git",
        "base": base,
        "root": root,
        "files": files,
        "truncated": seen.len() > 250,
        "diff": diff_str,
    }))
}

fn resolve_project_subpath(project_path: &str, rel_path: &str) -> Result<(String, PathBuf, String), Problem> {
    let root = safe_directory(project_path)?;
    if rel_path.contains('\0') || rel_path.contains('\\') || rel_path.contains(':') {
        return Err(Problem::bad_request("パスが無効です。"));
    }
    let clean = rel_path.trim_matches('/');
    if clean.is_empty() {
        return Ok((root.clone(), PathBuf::from(root), String::new()));
    }
    let mut current = PathBuf::from(&root);
    let mut parts = Vec::new();
    for part in clean.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(Problem::bad_request("相対パスに無効な要素が含まれています。"));
        }
        current.push(part);
        let meta = fs::symlink_metadata(&current)
            .map_err(|_| Problem::not_found("ファイルまたはフォルダが見つかりません。"))?;
        if meta.file_type().is_symlink() {
            return Err(Problem::bad_request("シンボリックリンクは参照できません。"));
        }
        parts.push(part);
    }
    let real = fs::canonicalize(&current)
        .map_err(|_| Problem::not_found("ファイルまたはフォルダが見つかりません。"))?;
    let real_str = real.to_string_lossy().to_string();
    #[cfg(windows)]
    let real_str = real_str.strip_prefix(r"\\?\").unwrap_or(&real_str).to_string();
    if !contains(&root, &real_str) {
        return Err(Problem::forbidden("プロジェクト外のパスは参照できません。"));
    }
    Ok((root, PathBuf::from(real_str), parts.join("/")))
}

pub fn list_project_files(project_path: &str, rel_path: &str) -> Result<Value, Problem> {
    let (_root, target, rel) = resolve_project_subpath(project_path, rel_path)?;
    let meta = fs::symlink_metadata(&target)
        .map_err(|_| Problem::not_found("ファイルまたはフォルダが見つかりません。"))?;
    if !meta.is_dir() {
        return Err(Problem::bad_request("ディレクトリではありません。"));
    }
    let rd = fs::read_dir(&target)
        .map_err(|_| Problem::forbidden("ディレクトリを読み取れません。"))?;
    let mut entries: Vec<(bool, String, String, u64)> = Vec::new();
    for item in rd.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "node_modules" {
            continue;
        }
        let Ok(ft) = item.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let item_path = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if ft.is_dir() {
            entries.push((true, name, item_path, 0));
        } else if ft.is_file() {
            if let Ok(m) = item.metadata() {
                entries.push((false, name, item_path, m.len()));
            }
        }
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let truncated = entries.len() > 200;
    entries.truncate(200);
    let out: Vec<Value> = entries
        .into_iter()
        .map(|(is_dir, name, path, size)| {
            json!({
                "name": name,
                "path": path,
                "kind": if is_dir { "dir" } else { "file" },
                "size": size,
            })
        })
        .collect();
    Ok(json!({ "path": rel, "entries": out, "truncated": truncated }))
}

pub fn read_project_file(project_path: &str, rel_path: &str) -> Result<Value, Problem> {
    let (_root, target, rel) = resolve_project_subpath(project_path, rel_path)?;
    if rel.is_empty() {
        return Err(Problem::bad_request("ファイルを指定してください。"));
    }
    let meta = fs::symlink_metadata(&target)
        .map_err(|_| Problem::not_found("ファイルまたはフォルダが見つかりません。"))?;
    if !meta.is_file() {
        return Err(Problem::bad_request("ファイルではありません。"));
    }
    const MAX_BYTES: usize = 256 * 1024;
    let size = meta.len() as usize;
    let to_read = size.min(MAX_BYTES);
    let mut file = fs::File::open(&target)
        .map_err(|_| Problem::forbidden("ファイルを読み取れません。"))?;
    let mut buf = vec![0u8; to_read];
    let n = file.read(&mut buf).unwrap_or(0);
    buf.truncate(n);
    if buf.contains(&0) {
        return Ok(json!({
            "path": rel, "binary": true, "size": size, "content": "", "truncated": false
        }));
    }
    let content = String::from_utf8_lossy(&buf).to_string();
    Ok(json!({
        "path": rel,
        "binary": false,
        "size": size,
        "content": content,
        "truncated": size > MAX_BYTES,
    }))
}
