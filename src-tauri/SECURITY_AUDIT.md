# Rust dependency advisory policy

`cargo audit` is a required CI gate (enforced without `--ignore` in `.github/workflows/ci.yml` and `scripts/architecture-invariants.node-test.js`).
Transitive advisories must not be added to a broad Cargo ignore list; resolve or re-evaluate with each Tauri/Wry dependency refresh.
