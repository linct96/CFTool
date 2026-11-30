fn main() {
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH");
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("linux") => assert_eq!(arch.as_deref(), Ok("x86_64"), "Linux 内置组件仅支持 x86_64"),
        Ok("macos") => assert_eq!(
            arch.as_deref(),
            Ok("aarch64"),
            "macOS 内置组件仅支持 Apple Silicon"
        ),
        Ok("windows") => assert_eq!(arch.as_deref(), Ok("x86_64"), "Windows 内置组件仅支持 x64"),
        _ => (),
    }
    tauri_build::build()
}
