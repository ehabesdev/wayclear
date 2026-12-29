; electron-builder bu makroları kendi akışının içinde çağırır.

!macro customHeader
  LangString closing ${LANG_ENGLISH} "Closing Wayclear..."
  LangString closing ${LANG_TURKISH} "Wayclear kapatılıyor..."
  LangString undoChanges ${LANG_ENGLISH} "Restoring the Windows settings..."
  LangString undoChanges ${LANG_TURKISH} "Windows ayarları geri alınıyor..."
  LangString deleteSettings ${LANG_ENGLISH} "Also delete your site list and settings?"
  LangString deleteSettings ${LANG_TURKISH} "Site listeniz ve ayarlarınız da silinsin mi?"

  ; NSIS'in kendi Türkçe metinlerindeki yazım yanlışları düzeltilir ("şeçiniz", "Litfen" gibi).
  !pragma warning push
  !pragma warning disable 6030
  !ifndef BUILD_UNINSTALLER
    LangString MUI_TEXT_DIRECTORY_TITLE ${LANG_TURKISH} "Kurulacağı klasör"
    LangString MUI_TEXT_DIRECTORY_SUBTITLE ${LANG_TURKISH} "$(^NameDA) programını kurmak istediğiniz klasörü seçin."
    LangString MUI_TEXT_FINISH_INFO_TITLE ${LANG_TURKISH} "$(^NameDA) kuruldu"
    LangString MUI_TEXT_FINISH_INFO_TEXT ${LANG_TURKISH} "Kurulumu kapatmak için Bitir düğmesine basın."
  !else
    LangString MUI_UNTEXT_WELCOME_INFO_TITLE ${LANG_TURKISH} "$(^NameDA) kaldırılacak"
    LangString MUI_UNTEXT_WELCOME_INFO_TEXT ${LANG_TURKISH} "Program silinir, Windows'ta yaptığı değişiklikler geri alınır. Program açıksa kendiliğinden kapanır.$\r$\n$\r$\n$_CLICK"
    LangString MUI_UNTEXT_UNINSTALLING_SUBTITLE ${LANG_TURKISH} "Lütfen $(^NameDA) kaldırılırken bekleyin."
    LangString MUI_UNTEXT_FINISH_TITLE ${LANG_TURKISH} "Kaldırma tamamlandı"
    LangString MUI_UNTEXT_FINISH_INFO_TITLE ${LANG_TURKISH} "$(^NameDA) kaldırıldı"
    LangString MUI_UNTEXT_FINISH_INFO_TEXT ${LANG_TURKISH} "Pencereyi kapatmak için Bitir düğmesine basın."
  !endif
  !pragma warning pop
!macroend

!macro useInstalledLanguage
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" Language
  ${If} $0 != ""
    StrCpy $LANGUAGE $0
  ${EndIf}
!macroend

; Dil listesi İngilizceyle, program zaten kuruluysa onun kurulduğu dille açılır.
!macro preInit
  StrCpy $LANGUAGE ${LANG_ENGLISH}
  !insertmacro useInstalledLanguage
!macroend

; Sertifika ve vekil ayarı kullanıcıya özgüdür; program da yalnızca ona kurulur.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; Öldürülen program Windows'un vekil ayarını geride bırakırdı; kendi kendine kapanması istenir.
!macro customCheckAppRunning
  ; Kaldırıcı kurulum klasörünü bütünüyle siler. Başka dosyaların durduğu bir klasör
  ; seçildiyse program onun içinde kendi klasörünü açar.
  !ifndef BUILD_UNINSTALLER
    ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${DirState} "$INSTDIR" $0
      ${If} $0 == 1
        StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
        StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${EndIf}
    ${EndIf}
  !endif
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    DetailPrint "$(closing)"
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
    Pop $0
    ${If} $0 != 0
      nsExec::Exec '"$CmdPath" /C taskkill /F /T /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"'
      Pop $0
    ${EndIf}
    Sleep 800
  ${EndIf}
!macroend

; Kurulumda seçilen dili program "language" dosyasından, sonraki kurulum ve kaldırıcı kayıttan okur.
!macro customInstall
  ; electron-builder kurulum dosyasının bir kopyasını saklar; kendini güncellemeyen programda 90 MB boşa durur.
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\${APP_PACKAGE_NAME}-updater"
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" Language $LANGUAGE
  FileOpen $0 "$INSTDIR\resources\language" w
  ${If} $LANGUAGE == ${LANG_TURKISH}
    FileWrite $0 "tr"
  ${Else}
    FileWrite $0 "en"
  ${EndIf}
  FileClose $0
!macroend

!macro customUnInit
  !insertmacro useInstalledLanguage
!macroend

; Güncelleme de kaldırıcıyı çalıştırır; o zaman hiçbir şey geri alınmaz.
!macro customUnInstall
  ${IfNot} ${isUpdated}
    DetailPrint "$(undoChanges)"
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --uninstall'
    Pop $0
    ; Ayar dosyası yoksa program hiç açılmamıştır; soracak bir şey yoktur.
    ${IfNot} ${FileExists} "$APPDATA\${APP_PACKAGE_NAME}\config.json"
    ${OrIf} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(deleteSettings)" /SD IDNO IDYES`
      RMDir /r "$APPDATA\${APP_PACKAGE_NAME}"
    ${EndIf}
  ${EndIf}
!macroend
