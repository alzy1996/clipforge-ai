; ClipForge NSIS installer hooks (tauri.conf.json bundle.windows.nsis.installerHooks; the macros are
; inserted by the installer template of the pinned Tauri CLI, 2.12.6).
;
; Why: in update mode (/UPDATE, which the in-app updater passes) the installer never runs the old
; uninstaller and only overwrites files one by one, so a file that an older engine bundle had and a
; newer one renamed or dropped would stay in <install dir>\engine for good. The engine reads whole
; folders from there (its database migrations, the game profiles, the Python packages), so one stray
; file can stop it from starting after an update.
;
; What: before the new files are copied, remove <install dir>\engine, only in update mode (the app
; and its engine have exited by then: the app stops the engine, then the updater ends the app before
; this installer runs) and only when it really is the ClipForge engine folder (its launch.json is
; there). The data folder with the AI models is not under the install dir and is never touched.
;
; OneDrive guard (first, before anything is copied): an install folder inside OneDrive (for example
; Desktop or Documents when OneDrive backs them up) failed on a real PC with "Error opening file for
; writing ... engine\fonts\OFL-Cairo.txt" (2026-12-05): OneDrive sync and Windows folder protection
; hold files there. Such a folder is replaced by the default %LOCALAPPDATA%\ClipForge, with a message.
; Matched by prefix: %OneDrive% (any OneDrive, also "OneDrive - <company>") and <profile>\OneDrive.
!macro NSIS_HOOK_PREINSTALL
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R2 0
  ReadEnvStr $R0 OneDrive
  ${If} $R0 != ""
    StrLen $R1 $R0
    StrCpy $R1 $INSTDIR $R1
    ${If} $R1 == $R0
      StrCpy $R2 1
    ${EndIf}
  ${EndIf}
  StrLen $R1 "$PROFILE\OneDrive"
  StrCpy $R1 $INSTDIR $R1
  ${If} $R1 == "$PROFILE\OneDrive"
    StrCpy $R2 1
  ${EndIf}
  ${If} $R2 = 1
    MessageBox MB_ICONINFORMATION|MB_OK "ClipForge cannot be installed in a OneDrive folder ($INSTDIR). It will be installed in its normal folder instead: $LOCALAPPDATA\ClipForge$\r$\n$\r$\nلا يمكن تثبيت ClipForge في مجلد OneDrive، لذلك سيُثبَّت في مجلده المعتاد." /SD IDOK
    StrCpy $INSTDIR "$LOCALAPPDATA\ClipForge"
    ; The template ran SetOutPath $INSTDIR just before this hook: point the copies at the new folder.
    ; Everything after the hook (files, uninstaller, registry) reads $INSTDIR, so all of it follows.
    SetOutPath $INSTDIR
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $R0
  ${If} $UpdateMode = 1
  ${AndIf} ${FileExists} "$INSTDIR\engine\launch.json"
    DetailPrint "Removing the previous engine files"
    RMDir /r "$INSTDIR\engine"
  ${EndIf}
!macroend
