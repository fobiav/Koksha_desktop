#!/usr/bin/env bash
# Правит сгенерированный проект android/: разрешения, версия, иконки.
# Запускается из android-app/ после «npx cap add android». Версия — $1, номер сборки — $2.
set -euo pipefail
VER="${1:-0.1.0}"; CODE="${2:-1}"
M=android/app/src/main/AndroidManifest.xml
G=android/app/build.gradle

# Разрешения: звонки, камера, уведомления, звук, фоновая работа звонка
python3 - "$M" <<'PY'
import sys,re
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
perms=["RECORD_AUDIO","MODIFY_AUDIO_SETTINGS","CAMERA","POST_NOTIFICATIONS","ACCESS_NETWORK_STATE","WAKE_LOCK","BLUETOOTH_CONNECT"]
add="".join(f'    <uses-permission android:name="android.permission.{x}" />\n' for x in perms if x not in s)
add+='    <uses-feature android:name="android.hardware.camera" android:required="false" />\n'
add+='    <uses-feature android:name="android.hardware.microphone" android:required="false" />\n'
s=s.replace("</manifest>",add+"</manifest>")
open(p,"w",encoding="utf-8").write(s)
PY

# Клавиатура: Capacitor в режиме edge-to-edge не учитывает её высоту (adjustResize на Android 15 не работает),
# поэтому добавляем ime в отступы WebView — окно сжимается и поле ввода поднимается над клавиатурой
W=node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/CapacitorWebView.java
sed -i 's/WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()/WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime()/' "$W"
grep -q "Type.ime()" "$W" || { echo "НЕ УДАЛОСЬ добавить ime в $W"; exit 1; }

# Клавиатура сжимает окно, а не перекрывает поле ввода
grep -q windowSoftInputMode "$M" || sed -i 's|<activity |<activity android:windowSoftInputMode="adjustResize" |' "$M"

# Версия
sed -i "s/versionCode [0-9]*/versionCode $CODE/; s/versionName \"[^\"]*\"/versionName \"$VER\"/" "$G"

# Иконки (обычная квадратная со скруглением, без адаптивной)
R=android/app/src/main/res
rm -rf "$R"/mipmap-anydpi-v26
python3 - "$R" <<'PY'
import sys, os
from PIL import Image
R=sys.argv[1]
src=Image.open("icon.png").convert("RGBA")
for n,sz in (("mdpi",48),("hdpi",72),("xhdpi",96),("xxhdpi",144),("xxxhdpi",192)):
    d=f"{R}/mipmap-{n}"; os.makedirs(d,exist_ok=True)
    im=src.resize((sz,sz),Image.LANCZOS)
    for name in ("ic_launcher.png","ic_launcher_round.png"):
        im.save(f"{d}/{name}")
    f=f"{d}/ic_launcher_foreground.png"
    if os.path.exists(f): os.remove(f)
PY
echo "patched: версия $VER ($CODE)"
