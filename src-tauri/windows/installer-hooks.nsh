; NSIS hooks, inserted into Tauri's installer template
; (`bundle.windows.nsis.installerHooks` in tauri.windows.conf.json).
;
; The main program imports DirectML.dll, which ONNX Runtime's build puts beside
; it. The MSI bundler packs every DLL it finds there. The NSIS bundler packs
; none, and the installed program would not start. A missing file stops makensis;
; check-windows-installer.mjs reports a DLL that is not listed here.

!macro NSIS_HOOK_POSTINSTALL
  !searchreplace COGNIA_BUILD_DIR "${MAINBINARYSRCPATH}" "\${MAINBINARYNAME}.exe" ""
  SetOutPath $INSTDIR
  File "/oname=DirectML.dll" "${COGNIA_BUILD_DIR}\DirectML.dll"
!macroend

; After the template removed its own files. It could not remove the directory
; while the DLL was still in it.
!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$INSTDIR\DirectML.dll"
  RMDir "$INSTDIR"
!macroend
