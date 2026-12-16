; Papagei: setup (Inno Setup 6.7). Built by scripts/installer.mjs (npm run installer):
;   ISCC /DAppVersion=<ver> [/DSkipSign] /Scedata=<sign command> installer\papagei.iss
; Source = the packaged folder dist\<ver>\Papagei-win32-x64 (npm run build, Papagei.exe signed).
;
; Interactive: asks "for all users" (admin, Program Files, HKLM) or "only for me" (no admin rights,
; %LOCALAPPDATA%\Programs, HKCU) and offers a desktop icon.
; Silent: Papagei-<ver>-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /ALLUSERS (or /CURRENTUSER)
;   [/DIR="..."] [/LOG="..."]   -> no desktop icon.
; Uninstall: "{app}\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
; Settings and downloaded models live in %APPDATA%\Papagei and stay; the interactive uninstall offers to
; delete them.

#ifndef AppVersion
  #error AppVersion missing: ISCC /DAppVersion=x.y.z
#endif
#define AppName "Papagei"
#define AppExe "Papagei.exe"

[Setup]
AppId={{9604B134-0406-44A8-BA70-D85B50A50EF5}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=ce-data, Christian Erpelding
AppPublisherURL=https://ce-data.de/
AppCopyright=(c) 2026 ce-data, Christian Erpelding
VersionInfoVersion={#AppVersion}
VersionInfoDescription={#AppName} Setup
DefaultDirName={autopf}\{#AppName}
DisableWelcomePage=no
DisableProgramGroupPage=yes
DisableDirPage=auto
DisableReadyPage=no
PrivilegesRequired=admin
PrivilegesRequiredOverridesAllowed=dialog commandline
UsedUserAreasWarning=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=..\dist\{#AppVersion}
OutputBaseFilename=Papagei-{#AppVersion}-setup
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
LicenseFile=..\LICENSE
; ce-data branding (images from installer\make-images.cjs); "dynamic" follows the Windows light/dark setting
WizardStyle=modern dynamic
WizardImageFile=images\wizard-light-100.png,images\wizard-light-125.png,images\wizard-light-150.png,images\wizard-light-175.png,images\wizard-light-200.png,images\wizard-light-250.png,images\wizard-light-300.png
WizardImageFileDynamicDark=images\wizard-dark-100.png,images\wizard-dark-125.png,images\wizard-dark-150.png,images\wizard-dark-175.png,images\wizard-dark-200.png,images\wizard-dark-250.png,images\wizard-dark-300.png
WizardSmallImageFile=images\small-100.png,images\small-125.png,images\small-150.png,images\small-175.png,images\small-200.png,images\small-250.png,images\small-300.png
WizardImageBackColor=white
WizardImageBackColorDynamicDark=#2b2b2b
WizardSmallImageBackColor=white
WizardSmallImageBackColorDynamicDark=#2b2b2b
Compression=lzma2/max
SolidCompression=yes
LZMAUseSeparateProcess=yes
CloseApplications=yes
RestartApplications=no
ShowLanguageDialog=no
LanguageDetectionMethod=uilanguage
#ifndef SkipSign
SignTool=cedata
SignedUninstaller=yes
#endif

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "de"; MessagesFile: "compiler:Languages\German.isl"
Name: "fr"; MessagesFile: "compiler:Languages\French.isl"
Name: "it"; MessagesFile: "compiler:Languages\Italian.isl"

[CustomMessages]
en.TaskDesktop=Desktop shortcut
en.RunApp=Start {#AppName}
en.RemoveData=Also delete Papagei's settings and downloaded speech and translation models (%1)?
de.TaskDesktop=Verknüpfung auf dem Desktop
de.RunApp={#AppName} starten
de.RemoveData=Auch die Einstellungen und die heruntergeladenen Sprach- und Übersetzungsmodelle von Papagei löschen (%1)?
fr.TaskDesktop=Raccourci sur le bureau
fr.RunApp=Démarrer {#AppName}
fr.RemoveData=Supprimer aussi les réglages de Papagei et les modèles de reconnaissance vocale et de traduction téléchargés (%1) ?
it.TaskDesktop=Collegamento sul desktop
it.RunApp=Avvia {#AppName}
it.RemoveData=Eliminare anche le impostazioni di Papagei e i modelli di riconoscimento vocale e di traduzione scaricati (%1)?

[Tasks]
Name: "desktopicon"; Description: "{cm:TaskDesktop}"; Flags: unchecked

[InstallDelete]
; files of the version installed before: nothing of it may stay behind
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"

[Files]
Source: "..\dist\{#AppVersion}\Papagei-win32-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:RunApp}"; Flags: postinstall nowait skipifsilent runasoriginaluser

[UninstallRun]
; /T takes the translation server along, which Papagei runs as a child process during a call
Filename: "{sys}\taskkill.exe"; Parameters: "/F /T /IM {#AppExe}"; Flags: runhidden; RunOnceId: "KillPapagei"

[UninstallDelete]
Type: dirifempty; Name: "{app}"

[Code]
// Settings and models (several GB) belong to the user, not to the installation: they stay unless the person
// uninstalling says otherwise. Never asked in a silent uninstall.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data: String;
begin
  if (CurUninstallStep = usPostUninstall) and not UninstallSilent then
  begin
    Data := ExpandConstant('{userappdata}\{#AppName}');
    if DirExists(Data) and (MsgBox(FmtMessage(CustomMessage('RemoveData'), [Data]), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES) then
      DelTree(Data, True, True, True);
  end;
end;
