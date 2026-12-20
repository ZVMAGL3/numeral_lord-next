$ErrorActionPreference = "Stop"
rustc --edition=2021 --target wasm32-unknown-unknown --crate-type cdylib -C opt-level=3 -C panic=abort -C strip=symbols -C lto=fat "$PSScriptRoot/lib.rs" -o "$PSScriptRoot/point.wasm"
if ($LASTEXITCODE) { throw "Wasm compilation failed" }
