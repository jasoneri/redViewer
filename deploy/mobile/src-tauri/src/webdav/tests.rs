//! Parser tests against real server output.
//!
//! The fixtures below are captured verbatim from a WebDAV server configured to be
//! awkward in the ways real servers are: a non-`D` namespace prefix, a first `propstat`
//! carrying 404 for unsupported properties, a relative `href`, and a percent-encoded
//! Chinese path. Each corresponds to a row in the design's 207 edge-case table.

use super::client::*;

/// One `response` for a directory, with the 404 propstat listed first.
const DIR_RESPONSE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<lp1:multistatus xmlns:lp1="DAV:">
  <lp1:response>
    <lp1:href>/demo/</lp1:href>
    <lp1:propstat>
      <lp1:prop><lp1:quota-available-bytes/><lp1:owner/></lp1:prop>
      <lp1:status>HTTP/1.1 404 Not Found</lp1:status>
    </lp1:propstat>
    <lp1:propstat>
      <lp1:prop>
        <lp1:resourcetype><lp1:collection/></lp1:resourcetype>
        <lp1:getlastmodified>Mon, 19 Oct 2026 09:15:48 GMT</lp1:getlastmodified>
        <lp1:displayname>demo</lp1:displayname>
      </lp1:prop>
      <lp1:status>HTTP/1.1 200 OK</lp1:status>
    </lp1:propstat>
  </lp1:response>
</lp1:multistatus>"#;

/// A file entry with a size, plus a percent-encoded Chinese name.
const FILE_RESPONSE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/demo/manga/%E5%A5%BD%E7%9A%84%E4%B9%A6/001.jpg</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype/>
        <D:getcontentlength>1234</D:getcontentlength>
        <D:getcontenttype>image/jpeg</D:getcontenttype>
        <D:getetag>"abc123"</D:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>"#;

/// A `href` with no leading slash, which must be resolved against the request URL.
const RELATIVE_RESPONSE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>relative-oops.txt</D:href>
    <D:propstat>
      <D:prop><D:resourcetype/><D:getcontentlength>7</D:getcontentlength></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>"#;

fn parse(body: &str, url: &str) -> Vec<DavNode> {
    super::client::parse_multistatus_for_test(body, url).expect("parse should succeed")
}

#[test]
fn namespace_prefix_is_irrelevant() {
    // `lp1:` must parse identically to `D:`; matching on the literal prefix would yield
    // nothing at all here.
    let nodes = parse(DIR_RESPONSE, "http://host:8080/demo");
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].name, "demo");
    assert!(nodes[0].is_dir, "collection element must set is_dir");
}

#[test]
fn non_200_propstat_is_skipped_not_fatal() {
    // The 404 propstat comes first. The entry must still surface with its real values,
    // and the directory must still be recognised as a directory.
    let nodes = parse(DIR_RESPONSE, "http://host:8080/demo");
    assert!(nodes[0].is_dir);
    assert_eq!(nodes[0].modified.as_deref(), Some("Mon, 19 Oct 2026 09:15:48 GMT"));
}

#[test]
fn percent_encoded_href_is_decoded() {
    let nodes = parse(FILE_RESPONSE, "http://host:8080/demo/manga/好的书");
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].name, "001.jpg");
    // The decoded path is what the UI shows; requests re-encode it.
    assert_eq!(nodes[0].href, "/demo/manga/好的书/001.jpg");
    assert_eq!(nodes[0].size, Some(1234));
    assert!(!nodes[0].is_dir);
}

#[test]
fn dav_node_serializes_in_camel_case_for_the_ui() {
    // `booksFromListing()` filters on `node.isDir`; a snake_case key silently makes
    // every directory look like a file and leaves the shelf permanently empty.
    let nodes = parse(DIR_RESPONSE, "http://host:8080/demo");
    let json = serde_json::to_value(&nodes[0]).expect("DavNode serializes");
    assert_eq!(json.get("isDir").and_then(|v| v.as_bool()), Some(true));
    assert!(
        json.get("is_dir").is_none(),
        "is_dir must not reach the WebView"
    );
    assert!(
        json.get("contentType").is_some(),
        "contentType must be camelCase"
    );
    assert!(
        json.get("content_type").is_none(),
        "content_type must not reach the WebView"
    );
}

#[test]
fn forbidden_body_classifies_bad_credentials_without_mislabelling_real_403s() {
    // OpenList answers wrong credentials with 403, not 401.
    assert!(matches!(
        WebDavError::from_forbidden_body("Invalid credentials"),
        WebDavError::Unauthorized
    ));
    assert!(matches!(
        WebDavError::from_forbidden_body("invalid CREDENTIALS"),
        WebDavError::Unauthorized
    ));
    // A Depth-less PROPFIND or a disabled "Webdav 读取" switch is still a real 403.
    assert!(matches!(
        WebDavError::from_forbidden_body("propfind-finite-depth"),
        WebDavError::Forbidden
    ));
    assert!(matches!(
        WebDavError::from_forbidden_body(""),
        WebDavError::Forbidden
    ));
}

#[test]
fn relative_href_resolves_against_request_url() {
    // Requesting `.../demo/` with a relative `href` must resolve to `/demo/relative-oops.txt`.
    // Treating it as rooted would produce `/relative-oops.txt` and a 404 later.
    let nodes = parse(RELATIVE_RESPONSE, "http://host:8080/demo/");
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].href, "/demo/relative-oops.txt");
    assert_eq!(nodes[0].name, "relative-oops.txt");
}

#[test]
fn directory_reports_no_size() {
    // A collection has no meaningful content length; reporting one would let the front end
    // compute bogus byte totals.
    let nodes = parse(DIR_RESPONSE, "http://host:8080/demo");
    assert_eq!(nodes[0].size, None);
}

#[test]
fn absolute_url_href_is_reduced_to_path() {
    let body = r#"<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:"><D:response><D:href>http://host:8080/demo/a.jpg</D:href>
<D:propstat><D:prop><D:resourcetype/><D:getcontentlength>5</D:getcontentlength></D:prop>
<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#;
    let nodes = parse(body, "http://host:8080/demo");
    assert_eq!(nodes[0].href, "/demo/a.jpg");
}

#[test]
fn entry_without_href_is_dropped() {
    // RFC 4918 requires href on every response; without one there is nothing to request.
    let body = r#"<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:"><D:response>
<D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response></D:multistatus>"#;
    assert!(parse(body, "http://host/demo").is_empty());
}

#[test]
fn malformed_xml_is_an_error_not_a_panic() {
    let result = super::client::parse_multistatus_for_test("<not-closed", "http://host/demo");
    assert!(result.is_err(), "truncated XML must surface as an error");
}

#[test]
fn root_id_is_stable_and_distinguishes_servers() {
    // Same server, same id, so cached chapters stay addressable across sessions.
    let a = super::disk::root_id("http://a:8080/dav");
    let b = super::disk::root_id("http://a:8080/dav/");
    assert_eq!(a, b, "trailing slashes must not change identity");

    // A different server, and a different subdirectory on the same server, must both land
    // in their own cache directory rather than overwriting another shelf's books.
    assert_ne!(a, super::disk::root_id("http://b:8080/dav"));
    assert_ne!(a, super::disk::root_id("http://a:8080/other"));
}

#[test]
fn sanitize_segment_blocks_traversal() {
    // Remote names are untrusted input and become path components on disk.
    assert_eq!(super::disk::sanitize_segment("../../etc"), "etc");
    assert_eq!(super::disk::sanitize_segment(".."), "_");
    assert_eq!(super::disk::sanitize_segment(""), "_");
    // Reserved device names would be unwritable on the Windows dev target.
    assert_eq!(super::disk::sanitize_segment("CON"), "_CON");
    // Ordinary names, including Chinese ones, pass through untouched.
    assert_eq!(super::disk::sanitize_segment("第 1 话"), "第 1 话");
}

#[test]
fn encode_path_segment_matches_expected_encoding() {
    // Chinese book and chapter names are the normal case, not an edge case.
    assert_eq!(encode_path_segment("好的书"), "%E5%A5%BD%E7%9A%84%E4%B9%A6");
    // Already-unreserved characters must not be escaped, or two clients would disagree
    // about the same path.
    assert_eq!(encode_path_segment("a-b_c.d~e"), "a-b_c.d~e");
    // A space is not unreserved and must be escaped.
    assert_eq!(encode_path_segment("a b"), "a%20b");
}

#[test]
fn path_of_extracts_the_path_component() {
    assert_eq!(path_of("http://host:8080/dav/a/b"), "/dav/a/b");
    assert_eq!(path_of("https://host/dav"), "/dav");
    assert_eq!(path_of("http://host"), "/");
    // Already a path: returned unchanged, so relative resolution stays idempotent.
    assert_eq!(path_of("/dav/x"), "/dav/x");
}

#[test]
fn cbz_page_selection_excludes_comic_info() {
    use super::cbz::{index_cbz, CbzIndex};

    // Build a real archive matching the producer's output: flat, deflated, and with
    // ComicInfo.xml sorting last. If the exclusion were missing, it would sort as a page.
    let dir = std::env::temp_dir().join(format!("rv-cbz-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("chapter.cbz");

    let jpeg = [0xff_u8, 0xd8, 0xff, 0xd9];
    {
        use std::io::Write;
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for name in ["001.jpg", "002.jpg", "003.jpg"] {
            zip.start_file(name, options).unwrap();
            zip.write_all(&jpeg).unwrap();
        }
        zip.start_file("ComicInfo.xml", options).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="utf-8"?><ComicInfo><Series>"#.as_slice(),
        )
        .unwrap();
        zip.write_all("好的书".as_bytes()).unwrap();
        zip.write_all(
            b"</Series><Number>7</Number><Title>\xe7\xac\xac\xe4\xb8\x83\xe8\xaf\x9d</Title><Writer>a</Writer></ComicInfo>",
        )
        .unwrap();
        zip.finish().unwrap();
    }

    let CbzIndex { pages, comic_info, .. } = index_cbz(&path).unwrap();

    assert_eq!(
        pages.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
        vec!["001.jpg", "002.jpg", "003.jpg"],
        "ComicInfo.xml must not appear as a page"
    );

    let info = comic_info.expect("ComicInfo.xml should be read");
    // UTF-8 round-trip of Chinese metadata, which has no XML namespace to rely on.
    assert_eq!(info.series.as_deref(), Some("好的书"));
    assert_eq!(info.number.as_deref(), Some("7"));
    assert_eq!(info.title.as_deref(), Some("第七话"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rejects_archive_whose_declared_size_exceeds_the_cap() {
    use super::cbz::extract_cbz;

    // A tiny file that *declares* a huge uncompressed size. The declared size comes from
    // the archive's own headers, so it is attacker-controlled; without a bound, extracting
    // it would exhaust the device's storage. Highly compressible content is what makes a
    // real bomb small on the wire, so the payload here is zeros.
    let base = std::env::temp_dir().join(format!("rv-cbz-bomb-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    let path = base.join("bomb.cbz");

    {
        use std::io::Write;
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zip.start_file("001.jpg", options).unwrap();
        // 300 MB of zeros compresses to a few hundred KB and exceeds MAX_PAGE_BYTES.
        let zeros = vec![0_u8; 64 * 1024];
        for _ in 0..(300 * 1024 * 1024 / zeros.len()) {
            zip.write_all(&zeros).unwrap();
        }
        zip.finish().unwrap();
    }

    let out = base.join("out");
    let result = extract_cbz(&path, &out, &mut |_, _, _| {});

    assert!(
        result.is_err(),
        "an archive declaring an oversized page must be refused, not extracted"
    );

    // Nothing may be left behind: a refusal that still wrote the pages would have already
    // consumed the storage the guard exists to protect.
    let leftovers: Vec<_> = std::fs::read_dir(&out)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| !name.ends_with(super::disk::PART_SUFFIX))
                .collect()
        })
        .unwrap_or_default();
    assert!(leftovers.is_empty(), "partial pages were left behind: {leftovers:?}");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn comparable_path_normalizes_encoded_urls_and_decoded_hrefs() {
    // The self-entry filter compares a percent-encoded request URL against the
    // already-decoded href Rust returns. Both must collapse to one representation or a
    // Chinese/Japanese directory appears to be its own child (qa-ui ⑤ FAIL).
    let url = "https://host.example/dav/openlist/cgs-webdav/manga/%E3%80%90%E6%88%91%E6%8E%A8%E7%9A%84%E5%AD%A9%E5%AD%90%E3%80%91/%E7%AC%AC165%E8%AF%9D/";
    let href = "/dav/openlist/cgs-webdav/manga/【我推的孩子】/第165话";
    assert_eq!(comparable_path(url), comparable_path(href));
    assert_eq!(comparable_path("/dav/a/b/"), comparable_path("/dav/a/b"));
    assert_ne!(
        comparable_path("/dav/a/b"),
        comparable_path("/dav/a/b/001.jpg")
    );
}

#[test]
fn cbz_placeholder_without_zip_magic_is_invalid_not_bad_response() {
    use super::cbz::index_cbz;

    let dir = std::env::temp_dir().join(format!("rv-cbz-placeholder-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("第2话.cbz");
    std::fs::write(&path, b"cbz-payload").unwrap();

    let result = index_cbz(&path);
    assert!(
        matches!(result, Err(WebDavError::InvalidCbz { .. })),
        "a placeholder must be InvalidCbz, got {result:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn invalid_cbz_serializes_as_invalid_cbz_kind() {
    let json = serde_json::to_value(WebDavError::InvalidCbz {
        detail: "缺少 ZIP 文件头".into(),
    })
    .unwrap();
    assert_eq!(
        json.get("kind").and_then(|v| v.as_str()),
        Some("invalidCbz")
    );
}
