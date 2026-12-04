//! Format and playlist building against saved `yt-dlp -J` answers. The expected output was made
//! by the Python services.py (the Docker server) from the same fixtures.

use serde_json::Value;

#[test]
fn info_matches_the_python_server() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let expected: Value = serde_json::from_slice(&std::fs::read(dir.join("expected.json")).unwrap()).unwrap();
    let cases = expected.as_object().unwrap();
    assert!(cases.len() >= 5);
    for (name, case) in cases {
        let info: Value = serde_json::from_slice(&std::fs::read(dir.join(format!("{name}.json"))).unwrap()).unwrap();
        let url = case["url"].as_str().unwrap();
        let start = case["start"].as_u64().unwrap();
        let got = engine::info::build_for(&info, url, start).unwrap();
        if got != case["expected"] {
            let (g, e) = (serde_json::to_string_pretty(&got).unwrap(), serde_json::to_string_pretty(&case["expected"]).unwrap());
            let first = g.lines().zip(e.lines()).position(|(a, b)| a != b).unwrap_or(0);
            panic!("{name} differs at line {first}:\n rust:   {}\n python: {}", g.lines().nth(first).unwrap_or(""), e.lines().nth(first).unwrap_or(""));
        }
    }
}
