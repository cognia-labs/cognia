//! Links the Visual C++ runtime into this package's Windows programs. The CLI ships
//! them on their own, and a clean Windows does not have `VCRUNTIME140.dll`. The
//! Universal CRT stays dynamic: Windows itself carries that one.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    static_vcruntime::metabuild();
}
