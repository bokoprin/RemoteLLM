use crate::error::apply_security_headers;
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;

pub struct EmbeddedAsset {
    pub route: &'static str,
    pub content_type: &'static str,
    pub etag: &'static str,
    pub cache_control: &'static str,
    pub compressible: bool,
    pub raw: &'static [u8],
    pub br: Option<&'static [u8]>,
    pub gz: Option<&'static [u8]>,
}

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub fn serve_static(path: &str, req_headers: &HeaderMap) -> Option<Response> {
    let asset = EMBEDDED_ASSETS.iter().find(|a| a.route == path)?;

    if req_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(asset.etag)
    {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NOT_MODIFIED;
        apply_security_headers(res.headers_mut());
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(asset.cache_control),
        );
        res.headers_mut()
            .insert(header::ETAG, HeaderValue::from_static(asset.etag));
        if asset.compressible {
            res.headers_mut()
                .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        }
        return Some(res);
    }

    let accept = req_headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let (bytes, encoding) = if asset.br.is_some() && accept.contains("br") {
        (asset.br.unwrap(), Some("br"))
    } else if asset.gz.is_some() && accept.contains("gzip") {
        (asset.gz.unwrap(), Some("gzip"))
    } else {
        (asset.raw, None)
    };

    let mut res = Response::new(Body::from(bytes));
    *res.status_mut() = StatusCode::OK;
    apply_security_headers(res.headers_mut());
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(asset.content_type),
    );
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(asset.cache_control),
    );
    res.headers_mut()
        .insert(header::ETAG, HeaderValue::from_static(asset.etag));
    if asset.compressible {
        res.headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    if let Some(enc) = encoding {
        res.headers_mut()
            .insert(header::CONTENT_ENCODING, HeaderValue::from_static(enc));
    }
    Some(res)
}
