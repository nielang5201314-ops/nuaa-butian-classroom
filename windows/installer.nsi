; 补天云课堂 Windows NSIS 安装脚本（Unicode / 仅当前用户无需管理员权限）
Unicode true

!define APP_NAME "补天云课堂"
!define APP_VERSION "1.3dev"
!define APP_PUBLISHER "补天云课堂"
!define APP_EXE "补天云课堂.exe"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ButianCloudClassroom"
!define WV2_GUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define WV2_URL "https://go.microsoft.com/fwlink/p/?LinkId=2124703"

Name "${APP_NAME} v${APP_VERSION}"
OutFile "..\补天云课堂-v${APP_VERSION}-Setup-win64.exe"
InstallDir "$LOCALAPPDATA\Programs\${APP_NAME}"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32

!include "MUI2.nsh"
!include "LogicLib.nsh"

!define MUI_ICON "..\build\.cache\AppIcon.ico"
!define MUI_UNICON "..\build\.cache\AppIcon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APP_NAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

VIProductVersion "1.3.0.0"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileDescription" "${APP_NAME} Windows 安装程序"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "LegalCopyright" "${APP_PUBLISHER}"

Function CloseRunningApp
  FindWindow $0 "ButianCloudClassroomWindowClass" ""
  ${If} $0 != 0
    ; Send WM_CLOSE (0x0010 = 16) so the running instance closes gracefully
    SendMessage $0 16 0 0
    Sleep 800
  ${EndIf}
FunctionEnd

Function un.CloseRunningApp
  FindWindow $0 "ButianCloudClassroomWindowClass" ""
  ${If} $0 != 0
    SendMessage $0 16 0 0
    Sleep 800
  ${EndIf}
FunctionEnd

Function .onInit
  SetRegView 64
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WV2_GUID}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WV2_GUID}" "pv"
  ${EndIf}
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\${WV2_GUID}" "pv"
  ${EndIf}
  ${If} $0 == ""
    MessageBox MB_YESNO|MB_ICONINFORMATION "检测到当前电脑可能未安装 Microsoft Edge WebView2 运行时（绝大多数 Win10/Win11 已自带）。$\r$\n$\r$\n是否立即打开微软官方下载页面？（安装后软件即可正常启动）" IDYES open_wv2 IDNO skip_wv2
    open_wv2:
      ExecShell "open" "${WV2_URL}"
    skip_wv2:
  ${EndIf}
FunctionEnd

Section "主程序" SecMain
  Call CloseRunningApp
  SetOutPath "$INSTDIR"
  File "..\build\.cache\win64\${APP_EXE}"
  File "..\build\.cache\win64\WebView2Loader.dll"
  File /r "..\build\.cache\win64\web"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Start menu shortcuts
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0

  ; Desktop shortcut
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; Register Add/Remove Programs (HKCU - no admin required)
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  Call un.CloseRunningApp
  Delete "$DESKTOP\${APP_NAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APP_NAME}"

  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR\web"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ; Note: intentionally preserves %APPDATA%\FeitianClassroom user data (notes, cookies, offline videos).
SectionEnd
