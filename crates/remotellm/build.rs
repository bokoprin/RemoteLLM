use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn mime_for(ext: &str) -> Option<&'static str> {
    match ext {
        "html" => Some("text/html; charset=utf-8"),
        "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "woff2" => Some("font/woff2"),
        "json" => Some("application/json; charset=utf-8"),
        "webmanifest" => Some("application/manifest+json"),
        _ => None,
    }
}

fn is_compressible(mime: &str) -> bool {
    mime.starts_with("text/")
        || mime.starts_with("application/json")
        || mime.starts_with("application/manifest+json")
        || mime == "image/svg+xml"
}

fn compress_br(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut writer = brotli::CompressorWriter::new(&mut out, 4096, 11, 22);
    writer.write_all(raw).ok()?;
    drop(writer);
    (out.len() < raw.len()).then_some(out)
}

fn compress_gz(raw: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(raw).ok()?;
    let out = encoder.finish().ok()?;
    (out.len() < raw.len()).then_some(out)
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir.parent().unwrap().parent().unwrap();
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let assets_out = out_dir.join("embedded_assets");
    let _ = fs::remove_dir_all(&assets_out);
    fs::create_dir_all(&assets_out).unwrap();

    println!("cargo:rerun-if-changed={}", repo_root.join("public").display());
    println!("cargo:rerun-if-changed={}", repo_root.join("dist/web").display());

    let mut entries: Vec<(String, PathBuf, &'static str, bool)> = Vec::new();

    for (route, rel, mime) in [
        ("/sw.js", "public/sw.js", "text/javascript; charset=utf-8"),
        ("/app.webmanifest", "public/app.webmanifest", "application/manifest+json"),
        ("/icon-192.png", "public/icon-192.png", "image/png"),
        ("/icon-512.png", "public/icon-512.png", "image/png"),
    ] {
        let p = repo_root.join(rel);
        if p.exists() {
            entries.push((route.to_string(), p, mime, false));
        }
    }

    let index_path = repo_root.join("dist/web/index.html");
    if index_path.exists() {
        entries.push(("/".to_string(), index_path, "text/html; charset=utf-8", false));
    }

    let dist_assets = repo_root.join("dist/web/assets");
    if let Ok(rd) = fs::read_dir(&dist_assets) {
        let mut files: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
        files.sort();
        for p in files {
            if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
                if let Some(mime) = mime_for(&ext.to_ascii_lowercase()) {
                    if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                        entries.push((format!("/assets/{name}"), p, mime, true));
                    }
                }
            }
        }
    }

    let mut code = String::from("pub static EMBEDDED_ASSETS: &[EmbeddedAsset] = &[\n");
    for (idx, (route, path, mime, immutable)) in entries.iter().enumerate() {
        let raw = fs::read(path).unwrap();
        let digest = Sha256::digest(&raw);
        let etag = format!("\"{}\"", &URL_SAFE_NO_PAD.encode(digest)[..16]);

        let raw_file = assets_out.join(format!("asset_{idx}.raw"));
        fs::write(&raw_file, &raw).unwrap();

        let compressible = is_compressible(mime) && raw.len() >= 512;
        let br_expr = if compressible {
            if let Some(br) = compress_br(&raw) {
                let p = assets_out.join(format!("asset_{idx}.br"));
                fs::write(&p, &br).unwrap();
                format!("Some(include_bytes!({:?}))", p.to_string_lossy())
            } else {
                "None".to_string()
            }
        } else {
            "None".to_string()
        };

        let gz_expr = if compressible {
            if let Some(gz) = compress_gz(&raw) {
                let p = assets_out.join(format!("asset_{idx}.gz"));
                fs::write(&p, &gz).unwrap();
                format!("Some(include_bytes!({:?}))", p.to_string_lossy())
            } else {
                "None".to_string()
            }
        } else {
            "None".to_string()
        };

        let cache_control = if *immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };

        code.push_str(&format!(
            "    EmbeddedAsset {{ route: {:?}, content_type: {:?}, etag: {:?}, cache_control: {:?}, compressible: {}, raw: include_bytes!({:?}), br: {}, gz: {} }},\n",
            route,
            mime,
            etag,
            cache_control,
            compressible,
            raw_file.to_string_lossy(),
            br_expr,
            gz_expr,
        ));
    }
    code.push_str("];\n");

    let generated = Path::new(&out_dir).join("embedded_assets.rs");
    fs::write(generated, code).unwrap();
}
