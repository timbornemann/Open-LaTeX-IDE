; This file is included before Tauri defines its MUI language constants.
LangString OpenLatexSidecarBusy 1033 "Setup cannot replace a bundled language component. Close Open LaTeX IDE and retry setup. If the file is still in use, restart Windows and run setup again before opening the app."
LangString OpenLatexSidecarBusy 1031 "Das Setup kann eine mitgelieferte Sprachkomponente nicht ersetzen. Schließe Open LaTeX IDE und starte das Setup erneut. Wird die Datei weiterhin verwendet, starte Windows neu und führe das Setup vor dem Öffnen der IDE erneut aus."

; Returns an empty string for a writable file or directory tree, or the path of
; the first entry that cannot be updated. Only open existing files, without
; changing them. Do not follow reparse points through the installation tree.
Function OpenLatexCheckSidecarTree
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4

  System::Call 'kernel32::GetFileAttributesW(w R0) i.R1'
  IntOp $R2 $R1 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
  ${If} $R1 != -1
  ${AndIf} $R2 = 0
    IntOp $R2 $R1 & 0x10 ; FILE_ATTRIBUTE_DIRECTORY
    ${If} $R2 != 0
      ClearErrors
      FindFirst $R1 $R2 "$R0\*"
      ${IfNot} ${Errors}
        StrCpy $R4 ""
        ${DoWhile} $R2 != ""
          ${If} $R2 != "."
          ${AndIf} $R2 != ".."
            StrCpy $R3 "$R0\$R2"
            Push $R3
            Call OpenLatexCheckSidecarTree
            Pop $R4
            ${If} $R4 != ""
              ${ExitDo}
            ${EndIf}
          ${EndIf}
          FindNext $R1 $R2
        ${Loop}
        FindClose $R1
        StrCpy $R0 $R4
      ${EndIf}
    ${Else}
      ; Match NSIS extraction access and share mode, but open without truncating.
      ; GENERIC_WRITE, FILE_SHARE_READ, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL.
      System::Call 'kernel32::CreateFileW(w R0, i 0x40000000, i 1, p 0, i 3, i 0x80, p 0) p.R1'
      ${If} $R1 P<> -1
        System::Call 'kernel32::CloseHandle(p R1)'
        StrCpy $R0 ""
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ; Disable Ignore for all subsequent bundled File instructions.
  AllowSkipFiles off

  ; Old installers use sidecars. Its Java process can outlive the old IDE.
  ; Only probe the incoming runtime tree. An update never replaces legacy files.
  IfFileExists "$INSTDIR\sidecars-v2" 0 openlatex_sidecars_ready
  Push $R0
  Push $R1
  StrCpy $R1 0
  ${Do}
    Push "$INSTDIR\sidecars-v2"
    Call OpenLatexCheckSidecarTree
    Pop $R0
    ${If} $R0 == ""
      ${ExitDo}
    ${EndIf}
    IntOp $R1 $R1 + 1
    ${If} $R1 >= 13
      ${ExitDo}
    ${EndIf}
    Sleep 250
  ${Loop}
  ${If} $R0 != ""
    DetailPrint "$R0"
    MessageBox MB_OK|MB_ICONSTOP "$(OpenLatexSidecarBusy)$\r$\n$\r$\n$R0" /SD IDOK
    SetErrorLevel 2
    Pop $R1
    Pop $R0
    Abort
  ${EndIf}
  Pop $R1
  Pop $R0
  openlatex_sidecars_ready:
  ClearErrors
!macroend
