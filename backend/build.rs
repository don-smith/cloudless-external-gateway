fn main() {
    println!("cargo:rerun-if-changed=../cloudless.package.json");
    let manifest: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string("../cloudless.package.json").expect("Package manifest"),
    )
    .expect("valid Package manifest");
    let version = manifest["version"].as_str().expect("Package version");
    semver::Version::parse(version).expect("valid Package release version");
    println!("cargo:rustc-env=CLOUDLESS_PACKAGE_VERSION={version}");
}
