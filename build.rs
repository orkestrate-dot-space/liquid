// Puts Liquid's guides into the program, as one compressed list of files.
use std::{collections::BTreeMap, env, fs, io::Write, path::Path};

fn add(files: &mut BTreeMap<String, String>, at: &Path, name: &str) {
    println!("cargo::rerun-if-changed={}", at.display());
    for e in fs::read_dir(at).unwrap_or_else(|e| panic!("{}: {e}", at.display())) {
        let e = e.unwrap();
        let name = format!("{name}/{}", e.file_name().to_str().unwrap());
        if e.path().is_dir() { add(files, &e.path(), &name) } else { files.insert(name, fs::read_to_string(e.path()).unwrap()); }
    }
}

fn main() {
    let mut files = BTreeMap::new();
    add(&mut files, Path::new("docs"), "docs");
    let out = fs::File::create(Path::new(&env::var("OUT_DIR").unwrap()).join("own.gz")).unwrap();
    let mut z = flate2::write::GzEncoder::new(out, flate2::Compression::best());
    z.write_all(serde_json::to_string(&files).unwrap().as_bytes()).unwrap();
    z.finish().unwrap();
}
